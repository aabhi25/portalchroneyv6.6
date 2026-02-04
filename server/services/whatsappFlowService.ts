import { db } from "../db";
import {
  whatsappFlows,
  whatsappFlowSteps,
  whatsappFlowSessions,
  whatsappSettings,
  type WhatsappFlow,
  type WhatsappFlowStep,
  type WhatsappFlowSession,
} from "@shared/schema";
import { eq, and, desc, sql, asc } from "drizzle-orm";

interface FlowStepOptions {
  buttons?: { id: string; title: string }[];
  dropdownItems?: { id: string; title: string }[];
  sections?: { title: string; rows: { id: string; title: string; description?: string }[] }[];
  buttonText?: string;
  inputValidation?: string;
}

interface NextStepMapping {
  [optionId: string]: string;
}

interface ProcessResult {
  handled: boolean;
  response?: {
    type: "text" | "buttons" | "list";
    text: string;
    buttons?: { id: string; title: string }[];
    sections?: { title: string; rows: { id: string; title: string; description?: string }[] }[];
    buttonText?: string;
  };
  shouldFallbackToAI?: boolean;
  flowCompleted?: boolean;
  collectedData?: Record<string, any>;
}

export class WhatsappFlowService {
  private readonly DEFAULT_SESSION_TIMEOUT_MINUTES = 30;

  async getActiveFlow(businessAccountId: string): Promise<WhatsappFlow | null> {
    const [flow] = await db
      .select()
      .from(whatsappFlows)
      .where(
        and(
          eq(whatsappFlows.businessAccountId, businessAccountId),
          eq(whatsappFlows.isActive, "true")
        )
      )
      .limit(1);
    return flow || null;
  }
  
  async getFlowById(flowId: string): Promise<WhatsappFlow | null> {
    const [flow] = await db
      .select()
      .from(whatsappFlows)
      .where(eq(whatsappFlows.id, flowId))
      .limit(1);
    return flow || null;
  }

  async getFlowSteps(flowId: string): Promise<WhatsappFlowStep[]> {
    const steps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId))
      .orderBy(asc(whatsappFlowSteps.stepOrder));
    
    // Check if any steps need normalization (have legacy "step_X" format)
    const needsNormalization = steps.some(s => s.stepKey.startsWith('step_'));
    
    if (needsNormalization) {
      await this.normalizeStepKeys(flowId, steps);
      // Re-fetch the normalized steps
      return await db
        .select()
        .from(whatsappFlowSteps)
        .where(eq(whatsappFlowSteps.flowId, flowId))
        .orderBy(asc(whatsappFlowSteps.stepOrder));
    }
    
    return steps;
  }
  
  private async normalizeStepKeys(flowId: string, steps: WhatsappFlowStep[]): Promise<void> {
    console.log(`[WhatsApp Flow] Normalizing legacy step keys for flow ${flowId}`);
    
    // Build mapping from old keys to new keys
    const keyMapping: Record<string, string> = {};
    for (let i = 0; i < steps.length; i++) {
      const oldKey = steps[i].stepKey;
      const newKey = String(i + 1);
      if (oldKey !== newKey) {
        keyMapping[oldKey] = newKey;
      }
    }
    
    // Update all step keys
    for (let i = 0; i < steps.length; i++) {
      const newKey = String(i + 1);
      await db
        .update(whatsappFlowSteps)
        .set({ stepKey: newKey })
        .where(eq(whatsappFlowSteps.id, steps[i].id));
    }
    
    // Update all Go-to references
    if (Object.keys(keyMapping).length > 0) {
      await this.updateGoToReferences(flowId, keyMapping);
      
      // Update currentStepKey in active sessions for this flow
      const activeSessions = await db
        .select()
        .from(whatsappFlowSessions)
        .where(
          and(
            eq(whatsappFlowSessions.flowId, flowId),
            eq(whatsappFlowSessions.status, "active")
          )
        );
      
      for (const session of activeSessions) {
        if (session.currentStepKey && keyMapping[session.currentStepKey]) {
          await db
            .update(whatsappFlowSessions)
            .set({ currentStepKey: keyMapping[session.currentStepKey] })
            .where(eq(whatsappFlowSessions.id, session.id));
          console.log(`[WhatsApp Flow] Updated session ${session.id} currentStepKey: ${session.currentStepKey} -> ${keyMapping[session.currentStepKey]}`);
        }
      }
    }
    
    console.log(`[WhatsApp Flow] Normalized ${steps.length} steps to numeric keys`);
  }

  async getStepByKey(flowId: string, stepKey: string): Promise<WhatsappFlowStep | null> {
    const [step] = await db
      .select()
      .from(whatsappFlowSteps)
      .where(
        and(
          eq(whatsappFlowSteps.flowId, flowId),
          eq(whatsappFlowSteps.stepKey, stepKey)
        )
      )
      .limit(1);
    return step || null;
  }

  async getActiveSession(
    businessAccountId: string,
    senderPhone: string
  ): Promise<WhatsappFlowSession | null> {
    const [session] = await db
      .select()
      .from(whatsappFlowSessions)
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.senderPhone, senderPhone),
          eq(whatsappFlowSessions.status, "active")
        )
      )
      .orderBy(desc(whatsappFlowSessions.createdAt))
      .limit(1);

    if (!session) return null;

    if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
      console.log(`[WhatsApp Flow] Session ${session.id} has expired (expiresAt: ${session.expiresAt})`);
      await this.expireSession(session.id);
      return null;
    }
    
    // Also check session timeout based on lastMessageAt
    const lastMessageTime = new Date(session.lastMessageAt);
    const now = new Date();
    const minutesSinceLastMessage = (now.getTime() - lastMessageTime.getTime()) / (1000 * 60);
    
    // Get the flow's session timeout setting
    const flow = await this.getActiveFlow(businessAccountId);
    const timeoutMinutes = flow?.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
    
    if (minutesSinceLastMessage > timeoutMinutes) {
      console.log(`[WhatsApp Flow] Session ${session.id} timed out after ${minutesSinceLastMessage.toFixed(1)} minutes (limit: ${timeoutMinutes} min)`);
      await this.expireSession(session.id);
      return null;
    }

    return session;
  }

  async startSession(
    businessAccountId: string,
    flowId: string,
    senderPhone: string,
    startStepKey: string
  ): Promise<WhatsappFlowSession> {
    await db
      .update(whatsappFlowSessions)
      .set({ status: "abandoned" })
      .where(
        and(
          eq(whatsappFlowSessions.businessAccountId, businessAccountId),
          eq(whatsappFlowSessions.senderPhone, senderPhone),
          eq(whatsappFlowSessions.status, "active")
        )
      );

    // Get the flow's session timeout setting
    const flow = await this.getFlowById(flowId);
    const timeoutMinutes = flow?.sessionTimeout || this.DEFAULT_SESSION_TIMEOUT_MINUTES;
    
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + timeoutMinutes);

    const [session] = await db
      .insert(whatsappFlowSessions)
      .values({
        businessAccountId,
        flowId,
        senderPhone,
        currentStepKey: startStepKey,
        status: "active",
        collectedData: {},
        lastMessageAt: new Date(),
        expiresAt,
      })
      .returning();

    console.log(`[WhatsApp Flow] Started new session for ${senderPhone}, step: ${startStepKey}`);
    return session;
  }

  async advanceSession(
    sessionId: string,
    nextStepKey: string,
    collectedData: Record<string, any>
  ): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({
        currentStepKey: nextStepKey,
        collectedData,
        lastMessageAt: new Date(),
      })
      .where(eq(whatsappFlowSessions.id, sessionId));

    console.log(`[WhatsApp Flow] Advanced session ${sessionId} to step: ${nextStepKey}`);
  }

  async completeSession(sessionId: string, collectedData: Record<string, any>): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({
        status: "completed",
        collectedData,
        lastMessageAt: new Date(),
      })
      .where(eq(whatsappFlowSessions.id, sessionId));

    console.log(`[WhatsApp Flow] Completed session ${sessionId}`);
  }

  async expireSession(sessionId: string): Promise<void> {
    await db
      .update(whatsappFlowSessions)
      .set({ status: "expired" })
      .where(eq(whatsappFlowSessions.id, sessionId));
  }

  async processMessage(
    businessAccountId: string,
    senderPhone: string,
    message: string
  ): Promise<ProcessResult> {
    console.log(`[WhatsApp Flow] Processing message from ${senderPhone}: "${message}"`);

    const activeFlow = await this.getActiveFlow(businessAccountId);
    if (!activeFlow) {
      console.log(`[WhatsApp Flow] No active flow for business ${businessAccountId}`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const steps = await this.getFlowSteps(activeFlow.id);
    if (steps.length === 0) {
      console.log(`[WhatsApp Flow] Flow ${activeFlow.id} has no steps`);
      return { handled: false, shouldFallbackToAI: true };
    }

    const normalizedMessage = message.trim().toLowerCase();
    
    // Normalize trigger keyword - treat empty/whitespace as null
    const triggerKeyword = activeFlow.triggerKeyword?.trim() || null;
    
    // Check if the message matches the trigger keyword - if so, ALWAYS restart the flow
    const isTriggerKeywordMatch = triggerKeyword && 
      triggerKeyword.length > 0 &&
      normalizedMessage === triggerKeyword.toLowerCase();
    
    if (isTriggerKeywordMatch) {
      console.log(`[WhatsApp Flow] Trigger keyword matched: "${activeFlow.triggerKeyword}" - restarting flow`);
      
      // Expire any existing session for this user
      const existingSession = await this.getActiveSession(businessAccountId, senderPhone);
      if (existingSession) {
        console.log(`[WhatsApp Flow] Expiring existing session ${existingSession.id} due to trigger keyword`);
        await this.expireSession(existingSession.id);
      }
      
      // Start a fresh session from step 1
      const startStep = steps[0];
      await this.startSession(
        businessAccountId,
        activeFlow.id,
        senderPhone,
        startStep.stepKey
      );

      return {
        handled: true,
        response: this.buildStepResponse(startStep),
      };
    }
    
    let session = await this.getActiveSession(businessAccountId, senderPhone);

    if (!session) {
      // No active session and no trigger keyword set - start the flow on any message
      if (triggerKeyword) {
        // Flow has a trigger keyword but message doesn't match - don't start the flow
        console.log(`[WhatsApp Flow] Message doesn't match trigger keyword "${triggerKeyword}"`);
        return { handled: false, shouldFallbackToAI: activeFlow.fallbackToAI === "true" };
      }

      // No trigger keyword configured - start flow on any message
      const startStep = steps[0];
      session = await this.startSession(
        businessAccountId,
        activeFlow.id,
        senderPhone,
        startStep.stepKey
      );

      return {
        handled: true,
        response: this.buildStepResponse(startStep),
      };
    }

    const currentStep = await this.getStepByKey(activeFlow.id, session.currentStepKey);
    if (!currentStep) {
      console.log(`[WhatsApp Flow] Current step not found: ${session.currentStepKey}`);
      await this.expireSession(session.id);
      return { handled: false, shouldFallbackToAI: true };
    }

    const collectedData = (session.collectedData as Record<string, any>) || {};

    if (currentStep.saveToField) {
      collectedData[currentStep.saveToField] = message;
    }

    let nextStepKey: string | null = null;
    const options = currentStep.options as FlowStepOptions | null;
    const nextStepMapping = currentStep.nextStepMapping as NextStepMapping | null;

    // Helper to resolve next step key - handles "__auto__" and empty values as "next in sequence"
    const resolveNextStepKey = (stepKey: string | undefined | null): string | null => {
      if (!stepKey || stepKey === "__auto__" || stepKey === "") {
        // Find the next step in sequence based on stepOrder
        const nextStep = steps.find(s => s.stepOrder === currentStep.stepOrder + 1);
        return nextStep ? nextStep.stepKey : null;
      }
      return stepKey;
    };

    if (currentStep.type === "buttons" && options?.buttons) {
      const selectedButton = options.buttons.find(
        (b) =>
          b.id.toLowerCase() === normalizedMessage ||
          b.title.toLowerCase() === normalizedMessage
      );

      if (selectedButton) {
        // Check if there's a specific mapping for this button
        const mappedStep = nextStepMapping?.[selectedButton.id];
        nextStepKey = resolveNextStepKey(mappedStep || currentStep.defaultNextStep);
        collectedData[currentStep.saveToField || "selection"] = selectedButton.title;
      } else {
        console.log(`[WhatsApp Flow] Invalid button selection: ${message}`);
        if (activeFlow.fallbackToAI === "true") {
          return { handled: false, shouldFallbackToAI: true };
        }
        return {
          handled: true,
          response: this.buildStepResponse(currentStep),
        };
      }
    } else if (currentStep.type === "dropdown" && options?.dropdownItems) {
      const selectedItem = options.dropdownItems.find(
        (item) =>
          item.id.toLowerCase() === normalizedMessage ||
          item.title.toLowerCase() === normalizedMessage
      );

      if (selectedItem) {
        // Check if there's a specific mapping for this item
        const mappedStep = nextStepMapping?.[selectedItem.id];
        nextStepKey = resolveNextStepKey(mappedStep || currentStep.defaultNextStep);
        collectedData[currentStep.saveToField || "selection"] = selectedItem.title;
      } else {
        console.log(`[WhatsApp Flow] Invalid dropdown selection: ${message}`);
        if (activeFlow.fallbackToAI === "true") {
          return { handled: false, shouldFallbackToAI: true };
        }
        return {
          handled: true,
          response: this.buildStepResponse(currentStep),
        };
      }
    } else if (currentStep.type === "list" && options?.sections) {
      let selectedRow: { id: string; title: string } | undefined;
      for (const section of options.sections) {
        const found = section.rows.find(
          (r) =>
            r.id.toLowerCase() === normalizedMessage ||
            r.title.toLowerCase() === normalizedMessage
        );
        if (found) {
          selectedRow = found;
          break;
        }
      }

      if (selectedRow) {
        // Check if there's a specific mapping for this row
        const mappedStep = nextStepMapping?.[selectedRow.id];
        nextStepKey = resolveNextStepKey(mappedStep || currentStep.defaultNextStep);
        collectedData[currentStep.saveToField || "selection"] = selectedRow.title;
      } else {
        console.log(`[WhatsApp Flow] Invalid list selection: ${message}`);
        if (activeFlow.fallbackToAI === "true") {
          return { handled: false, shouldFallbackToAI: true };
        }
        return {
          handled: true,
          response: this.buildStepResponse(currentStep),
        };
      }
    } else if (currentStep.type === "input" || currentStep.type === "text") {
      nextStepKey = resolveNextStepKey(currentStep.defaultNextStep);
    }

    if (!nextStepKey) {
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        response: {
          type: "text",
          text: "Thank you! Your information has been recorded.",
        },
      };
    }

    if (nextStepKey === "end" || nextStepKey === "complete") {
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        response: {
          type: "text",
          text: "Thank you! Your information has been recorded.",
        },
      };
    }

    const nextStep = await this.getStepByKey(activeFlow.id, nextStepKey);
    if (!nextStep) {
      console.log(`[WhatsApp Flow] Next step not found: ${nextStepKey}`);
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
      };
    }

    await this.advanceSession(session.id, nextStepKey, collectedData);

    if (nextStep.type === "end") {
      await this.completeSession(session.id, collectedData);
      return {
        handled: true,
        flowCompleted: true,
        collectedData,
        response: {
          type: "text",
          text: nextStep.prompt,
        },
      };
    }

    return {
      handled: true,
      response: this.buildStepResponse(nextStep),
    };
  }

  private buildStepResponse(step: WhatsappFlowStep): ProcessResult["response"] {
    const options = step.options as FlowStepOptions | null;

    switch (step.type) {
      case "buttons":
        return {
          type: "buttons",
          text: step.prompt,
          buttons: options?.buttons || [],
        };

      case "dropdown":
        return {
          type: "list",
          text: step.prompt,
          sections: [{
            title: "Options",
            rows: (options?.dropdownItems || []).map(item => ({
              id: item.id,
              title: item.title,
            })),
          }],
          buttonText: "Select Option",
        };

      case "list":
        return {
          type: "list",
          text: step.prompt,
          sections: options?.sections || [],
          buttonText: options?.buttonText || "Select",
        };

      case "text":
      case "input":
      case "end":
      default:
        return {
          type: "text",
          text: step.prompt,
        };
    }
  }

  async getAllFlows(businessAccountId: string): Promise<WhatsappFlow[]> {
    return await db
      .select()
      .from(whatsappFlows)
      .where(eq(whatsappFlows.businessAccountId, businessAccountId))
      .orderBy(desc(whatsappFlows.createdAt));
  }

  async createFlow(
    businessAccountId: string,
    name: string,
    description?: string
  ): Promise<WhatsappFlow> {
    const [flow] = await db
      .insert(whatsappFlows)
      .values({
        businessAccountId,
        name,
        description,
        isActive: "false",
        fallbackToAI: "true",
      })
      .returning();

    console.log(`[WhatsApp Flow] Created flow: ${flow.id}`);
    return flow;
  }

  async updateFlow(
    flowId: string,
    updates: Partial<{
      name: string;
      description: string | null;
      isActive: string;
      triggerKeyword: string | null;
      fallbackToAI: string;
      sessionTimeout: number | null;
    }>
  ): Promise<WhatsappFlow | null> {
    if (updates.isActive === "true") {
      const [flow] = await db.select().from(whatsappFlows).where(eq(whatsappFlows.id, flowId));
      if (flow) {
        await db
          .update(whatsappFlows)
          .set({ isActive: "false" })
          .where(
            and(
              eq(whatsappFlows.businessAccountId, flow.businessAccountId),
              sql`${whatsappFlows.id} != ${flowId}`
            )
          );
      }
    }

    const [updated] = await db
      .update(whatsappFlows)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(whatsappFlows.id, flowId))
      .returning();

    return updated || null;
  }

  async deleteFlow(flowId: string): Promise<void> {
    await db.delete(whatsappFlows).where(eq(whatsappFlows.id, flowId));
    console.log(`[WhatsApp Flow] Deleted flow: ${flowId}`);
  }

  async createStep(
    flowId: string,
    stepData: {
      stepKey: string;
      stepOrder: number;
      type: string;
      prompt: string;
      options?: FlowStepOptions;
      nextStepMapping?: NextStepMapping;
      defaultNextStep?: string;
      saveToField?: string;
    }
  ): Promise<WhatsappFlowStep> {
    const [step] = await db
      .insert(whatsappFlowSteps)
      .values({
        flowId,
        ...stepData,
      })
      .returning();

    console.log(`[WhatsApp Flow] Created step: ${step.id} (${step.stepKey})`);
    return step;
  }

  async updateStep(
    stepId: string,
    updates: Partial<{
      stepKey: string;
      stepOrder: number;
      type: string;
      prompt: string;
      options: FlowStepOptions;
      nextStepMapping: NextStepMapping;
      defaultNextStep: string;
      saveToField: string;
    }>
  ): Promise<WhatsappFlowStep | null> {
    const [updated] = await db
      .update(whatsappFlowSteps)
      .set(updates)
      .where(eq(whatsappFlowSteps.id, stepId))
      .returning();

    return updated || null;
  }

  async deleteStep(stepId: string): Promise<void> {
    // Get the step first to know its flowId and order
    const [stepToDelete] = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.id, stepId))
      .limit(1);

    if (!stepToDelete) {
      console.log(`[WhatsApp Flow] Step not found for deletion: ${stepId}`);
      return;
    }

    const flowId = stepToDelete.flowId;
    const deletedOrder = stepToDelete.stepOrder;

    // Get the old stepKey for updating references
    const deletedStepKey = stepToDelete.stepKey;

    // Delete the step
    await db.delete(whatsappFlowSteps).where(eq(whatsappFlowSteps.id, stepId));
    console.log(`[WhatsApp Flow] Deleted step: ${stepId}`);

    // Get remaining steps in order
    const remainingSteps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId))
      .orderBy(whatsappFlowSteps.stepOrder);

    // Build a mapping of old stepKey -> new stepKey
    const keyMapping: Record<string, string> = {};
    for (let i = 0; i < remainingSteps.length; i++) {
      const oldKey = remainingSteps[i].stepKey;
      const newKey = String(i + 1);
      if (oldKey !== newKey) {
        keyMapping[oldKey] = newKey;
      }
    }

    // Update stepOrder and stepKey for all remaining steps
    for (let i = 0; i < remainingSteps.length; i++) {
      const newKey = String(i + 1);
      await db
        .update(whatsappFlowSteps)
        .set({ stepOrder: i, stepKey: newKey })
        .where(eq(whatsappFlowSteps.id, remainingSteps[i].id));
    }

    // Update Go-to references in buttons and dropdown options
    await this.updateGoToReferences(flowId, keyMapping, deletedStepKey);

    console.log(`[WhatsApp Flow] Renumbered ${remainingSteps.length} remaining steps with new stepKeys`);
  }

  private async updateGoToReferences(
    flowId: string,
    keyMapping: Record<string, string>,
    deletedStepKey?: string
  ): Promise<void> {
    // Get all steps in this flow to update their Go-to references
    const steps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId))
      .orderBy(whatsappFlowSteps.stepOrder);

    // Helper to get next step key or null if no next step exists
    const getNextStepKey = (currentStepOrder: number): string | null => {
      const nextStep = steps.find(s => s.stepOrder === currentStepOrder + 1);
      return nextStep ? keyMapping[nextStep.stepKey] || nextStep.stepKey : null;
    };

    for (const step of steps) {
      let needsUpdate = false;
      const options = step.options as any || {};
      let updatedOptions = { ...options };
      let updatedDefaultNextStep: string | null = step.defaultNextStep;

      // Update defaultNextStep reference
      if (step.defaultNextStep) {
        if (deletedStepKey && step.defaultNextStep === deletedStepKey) {
          // If pointing to deleted step, use the next sequential step or clear it
          const nextKey = getNextStepKey(step.stepOrder);
          updatedDefaultNextStep = nextKey;
          needsUpdate = true;
        } else if (keyMapping[step.defaultNextStep]) {
          updatedDefaultNextStep = keyMapping[step.defaultNextStep];
          needsUpdate = true;
        }
      }

      // Update button nextStep references (stored in options.buttons)
      if (options.buttons && Array.isArray(options.buttons)) {
        updatedOptions.buttons = options.buttons.map((btn: any) => {
          if (btn.nextStep) {
            // If this points to the deleted step, use next sequential step
            if (deletedStepKey && btn.nextStep === deletedStepKey) {
              needsUpdate = true;
              const nextKey = getNextStepKey(step.stepOrder);
              return { ...btn, nextStep: nextKey || undefined };
            }
            // If this points to a renamed step, update it
            if (keyMapping[btn.nextStep]) {
              needsUpdate = true;
              return { ...btn, nextStep: keyMapping[btn.nextStep] };
            }
          }
          return btn;
        });
      }

      // Update dropdown item nextStep references (stored in options.dropdownItems)
      if (options.dropdownItems && Array.isArray(options.dropdownItems)) {
        updatedOptions.dropdownItems = options.dropdownItems.map((item: any) => {
          if (item.nextStep) {
            // If this points to the deleted step, use next sequential step
            if (deletedStepKey && item.nextStep === deletedStepKey) {
              needsUpdate = true;
              const nextKey = getNextStepKey(step.stepOrder);
              return { ...item, nextStep: nextKey || undefined };
            }
            // If this points to a renamed step, update it
            if (keyMapping[item.nextStep]) {
              needsUpdate = true;
              return { ...item, nextStep: keyMapping[item.nextStep] };
            }
          }
          return item;
        });
      }

      // Also update nextStepMapping if present
      if (step.nextStepMapping) {
        const nextStepMapping = step.nextStepMapping as Record<string, string>;
        let updatedMapping: Record<string, string> = {};
        let mappingNeedsUpdate = false;

        for (const [key, value] of Object.entries(nextStepMapping)) {
          if (deletedStepKey && value === deletedStepKey) {
            const nextKey = getNextStepKey(step.stepOrder);
            if (nextKey) {
              updatedMapping[key] = nextKey;
            }
            // If no next step, just remove this mapping entry
            mappingNeedsUpdate = true;
          } else if (keyMapping[value]) {
            updatedMapping[key] = keyMapping[value];
            mappingNeedsUpdate = true;
          } else {
            updatedMapping[key] = value;
          }
        }

        if (mappingNeedsUpdate) {
          needsUpdate = true;
          await db
            .update(whatsappFlowSteps)
            .set({ nextStepMapping: updatedMapping })
            .where(eq(whatsappFlowSteps.id, step.id));
        }
      }

      if (needsUpdate) {
        await db
          .update(whatsappFlowSteps)
          .set({ 
            options: updatedOptions,
            defaultNextStep: updatedDefaultNextStep 
          })
          .where(eq(whatsappFlowSteps.id, step.id));
        console.log(`[WhatsApp Flow] Updated Go-to references in step ${step.id}`);
      }
    }
  }

  async reorderSteps(flowId: string, stepIds: string[]): Promise<void> {
    // Get existing steps for this flow to validate
    const existingSteps = await db
      .select()
      .from(whatsappFlowSteps)
      .where(eq(whatsappFlowSteps.flowId, flowId));

    const existingIds = new Set(existingSteps.map((s) => s.id));
    const stepMap = new Map(existingSteps.map((s) => [s.id, s]));

    // Validate all provided stepIds belong to this flow
    const validStepIds = stepIds.filter((id) => existingIds.has(id));

    if (validStepIds.length === 0) {
      console.log(`[WhatsApp Flow] No valid step IDs provided for reordering flow ${flowId}`);
      return;
    }

    // Build a mapping of old stepKey -> new stepKey
    const keyMapping: Record<string, string> = {};
    for (let i = 0; i < validStepIds.length; i++) {
      const step = stepMap.get(validStepIds[i]);
      if (step) {
        const oldKey = step.stepKey;
        const newKey = String(i + 1);
        if (oldKey !== newKey) {
          keyMapping[oldKey] = newKey;
        }
      }
    }

    // Update each step's order and stepKey based on its position in the array
    for (let i = 0; i < validStepIds.length; i++) {
      const newKey = String(i + 1);
      await db
        .update(whatsappFlowSteps)
        .set({ stepOrder: i, stepKey: newKey })
        .where(
          and(
            eq(whatsappFlowSteps.id, validStepIds[i]),
            eq(whatsappFlowSteps.flowId, flowId)
          )
        );
    }

    // Update Go-to references in buttons and dropdown options
    if (Object.keys(keyMapping).length > 0) {
      await this.updateGoToReferences(flowId, keyMapping);
    }

    console.log(`[WhatsApp Flow] Reordered ${validStepIds.length} steps for flow ${flowId} with updated stepKeys`);
  }
}

export const whatsappFlowService = new WhatsappFlowService();
