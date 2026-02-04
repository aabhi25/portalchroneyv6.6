import OpenAI from "openai";
import { db } from "../db";
import { 
  whatsappSettings, 
  whatsappLeads,
  businessAccounts,
  widgetSettings,
  type WhatsappSettings,
  type InsertWhatsappLead
} from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { vectorSearchService } from "./vectorSearchService";
import { faqEmbeddingService } from "./faqEmbeddingService";

interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
}

export class WhatsappAutoReplyService {
  
  async generateAndSendReply(
    businessAccountId: string,
    senderPhone: string,
    userMessage: string,
    incomingMessageUuid?: string
  ): Promise<{ success: boolean; reply?: string; error?: string }> {
    try {
      console.log(`[WhatsApp Auto-Reply] Processing message from ${senderPhone}`);
      
      // Fetch fresh settings to ensure we have latest configuration
      const [settings] = await db
        .select()
        .from(whatsappSettings)
        .where(eq(whatsappSettings.businessAccountId, businessAccountId))
        .limit(1);
        
      if (!settings) {
        console.error(`[WhatsApp Auto-Reply] No WhatsApp settings found for business: ${businessAccountId}`);
        return { success: false, error: "WhatsApp settings not configured" };
      }
      
      if (settings.autoReplyEnabled !== "true") {
        console.log(`[WhatsApp Auto-Reply] Auto-reply disabled for business: ${businessAccountId}`);
        return { success: false, error: "Auto-reply is disabled" };
      }
      
      const businessAccount = await db.query.businessAccounts.findFirst({
        where: eq(businessAccounts.id, businessAccountId)
      });
      
      if (!businessAccount) {
        console.error(`[WhatsApp Auto-Reply] Business account not found: ${businessAccountId}`);
        return { success: false, error: "Business account not found" };
      }

      const apiKey = businessAccount.openaiApiKey || process.env.OPENAI_API_KEY;
      if (!apiKey) {
        console.error(`[WhatsApp Auto-Reply] No OpenAI API key available`);
        return { success: false, error: "No OpenAI API key configured" };
      }

      const conversationHistory = await this.getConversationHistory(businessAccountId, senderPhone);
      
      const { context: businessContext, widgetCustomInstructions } = await this.buildBusinessContext(businessAccountId, userMessage);
      
      // Combine widget custom instructions with WhatsApp-specific custom prompt
      // Widget instructions take precedence (same as chatbot behavior)
      const combinedInstructions = [
        widgetCustomInstructions,
        settings.customPrompt
      ].filter(Boolean).join('\n\n');
      
      const aiReply = await this.generateAIResponse(
        apiKey,
        userMessage,
        conversationHistory,
        businessContext,
        combinedInstructions || undefined,
        businessAccount.name || "the business",
        businessAccount.description || undefined
      );
      
      if (!aiReply) {
        return { success: false, error: "Failed to generate AI response" };
      }
      
      const sendResult = await this.sendWhatsAppMessage(
        settings,
        senderPhone,
        aiReply,
        incomingMessageUuid
      );
      
      if (!sendResult.success) {
        console.error(`[WhatsApp Auto-Reply] Failed to send message: ${sendResult.error}`);
        return { success: false, error: sendResult.error };
      }
      
      await this.storeOutgoingMessage(businessAccountId, senderPhone, aiReply);
      
      console.log(`[WhatsApp Auto-Reply] Successfully sent reply to ${senderPhone}`);
      return { success: true, reply: aiReply };
      
    } catch (error) {
      console.error(`[WhatsApp Auto-Reply] Error:`, error);
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  private async getConversationHistory(
    businessAccountId: string, 
    senderPhone: string
  ): Promise<ConversationMessage[]> {
    const recentMessages = await db
      .select({
        rawMessage: whatsappLeads.rawMessage,
        direction: whatsappLeads.direction,
        receivedAt: whatsappLeads.receivedAt
      })
      .from(whatsappLeads)
      .where(
        and(
          eq(whatsappLeads.businessAccountId, businessAccountId),
          eq(whatsappLeads.senderPhone, senderPhone)
        )
      )
      .orderBy(desc(whatsappLeads.receivedAt))
      .limit(10);
    
    return recentMessages
      .reverse()
      .filter(msg => msg.rawMessage)
      .map(msg => ({
        role: (msg.direction === "outgoing" ? "assistant" : "user") as "user" | "assistant",
        content: msg.rawMessage || "",
        timestamp: msg.receivedAt
      }));
  }

  private async buildBusinessContext(
    businessAccountId: string,
    userMessage: string
  ): Promise<{ context: string; widgetCustomInstructions: string | null }> {
    let context = "";
    let widgetCustomInstructions: string | null = null;
    
    console.log(`[WhatsApp Auto-Reply] Building comprehensive business context for: ${businessAccountId}`);
    
    try {
      // 1. Fetch business account details for description
      const businessAccount = await db.query.businessAccounts.findFirst({
        where: eq(businessAccounts.id, businessAccountId)
      });
      
      if (businessAccount?.description) {
        context += `BUSINESS OVERVIEW:\n${businessAccount.description}\n\n`;
        console.log(`[WhatsApp Auto-Reply] Added business description (${businessAccount.description.length} chars)`);
      }
      
      // 2. Fetch widget settings for custom instructions (same as chatbot uses)
      const [widgetSetting] = await db
        .select()
        .from(widgetSettings)
        .where(eq(widgetSettings.businessAccountId, businessAccountId))
        .limit(1);
      
      if (widgetSetting?.customInstructions) {
        widgetCustomInstructions = widgetSetting.customInstructions;
        console.log(`[WhatsApp Auto-Reply] Found widget custom instructions (${widgetCustomInstructions.length} chars)`);
      }
      
      // 3. Semantic search on knowledge base (PDFs/URLs) - same threshold as chatbot (0.50)
      const searchResults = await vectorSearchService.search(
        userMessage,
        businessAccountId,
        5, // Top 5 chunks
        0.50 // Match chatbot's 50% similarity threshold
      );
      
      if (searchResults.length > 0) {
        context += `🔒 CRITICAL DOCUMENT KNOWLEDGE - HIGHEST PRIORITY:\n`;
        context += `The following information was found in your business's training documents.\n`;
        context += `This is BUSINESS-SPECIFIC information that you MUST use to answer questions.\n\n`;
        
        searchResults.forEach((result, idx) => {
          context += `[Document Excerpt ${idx + 1} from ${result.documentName}]:\n`;
          context += `${result.chunkText}\n\n`;
        });
        
        console.log(`[WhatsApp Auto-Reply] Added ${searchResults.length} document chunks from vector search`);
      }
      
      // 4. Check if business has embedded FAQs
      const hasEmbeddedFaqs = await faqEmbeddingService.hasEmbeddedFAQs(businessAccountId);
      console.log(`[WhatsApp Auto-Reply] Business has embedded FAQs: ${hasEmbeddedFaqs}`);
      
      // 5. Semantic FAQ search using pre-stored embeddings (matches chatbot behavior)
      const relevantFaqs = await faqEmbeddingService.searchFAQs(
        userMessage,
        businessAccountId,
        5, // Top 5 relevant FAQs
        0.50 // Match chatbot's 50% similarity threshold
      );
      
      if (relevantFaqs.length > 0) {
        context += `BUSINESS KNOWLEDGE (FAQs):\n`;
        context += `The following FAQs are relevant to the customer's query:\n\n`;
        
        for (const faq of relevantFaqs) {
          context += `Q: ${faq.question}\nA: ${faq.answer}\n\n`;
        }
        
        console.log(`[WhatsApp Auto-Reply] Added ${relevantFaqs.length} semantically relevant FAQs`);
      } else if (hasEmbeddedFaqs) {
        console.log(`[WhatsApp Auto-Reply] WARNING: FAQs exist but none matched the query (similarity too low)`);
      } else {
        console.log(`[WhatsApp Auto-Reply] WARNING: No embedded FAQs found for this business`);
      }
      
    } catch (error) {
      console.error(`[WhatsApp Auto-Reply] Context building error:`, error);
    }
    
    console.log(`[WhatsApp Auto-Reply] ========== CONTEXT SUMMARY ==========`);
    console.log(`[WhatsApp Auto-Reply] User query: "${userMessage}"`);
    console.log(`[WhatsApp Auto-Reply] Total context length: ${context.length} chars`);
    console.log(`[WhatsApp Auto-Reply] Has custom instructions: ${!!widgetCustomInstructions}`);
    if (context.length > 0) {
      console.log(`[WhatsApp Auto-Reply] Context preview (first 500 chars):`);
      console.log(context.substring(0, 500));
    } else {
      console.log(`[WhatsApp Auto-Reply] WARNING: No context built - AI will have no training data!`);
    }
    console.log(`[WhatsApp Auto-Reply] =====================================`);
    return { context, widgetCustomInstructions };
  }

  private async generateAIResponse(
    apiKey: string,
    userMessage: string,
    conversationHistory: ConversationMessage[],
    businessContext: string,
    customPrompt?: string,
    businessName: string = "the business",
    businessDescription?: string
  ): Promise<string | null> {
    try {
      const openai = new OpenAI({ apiKey });
      
      // Build comprehensive system prompt matching chatbot behavior
      // Add current date context (same as chatbot)
      const now = new Date();
      const istDateFormatter = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
      const currentDate = istDateFormatter.format(now);
      
      let systemPrompt = `You are a helpful AI assistant for ${businessName}${businessDescription ? ` - ${businessDescription}` : ''}, responding to customer inquiries via WhatsApp.

CURRENT DATE: ${currentDate}

CORE GUIDELINES:
- Be friendly, professional, and helpful
- Keep responses concise but complete (WhatsApp format - not too long)
- ALWAYS prioritize information from the business context below
- If the business context contains relevant information, USE IT to answer accurately
- If you don't know something specific, say so politely and offer to help with something else
- NEVER make up information not provided in the context
- Use simple, conversational language appropriate for WhatsApp

`;

      // Add custom instructions FIRST (highest priority, same as chatbot)
      if (customPrompt) {
        systemPrompt += `CUSTOM BUSINESS INSTRUCTIONS (FOLLOW THESE CAREFULLY):\n${customPrompt}\n\n`;
      }
      
      // Add business context (knowledge base, FAQs, etc.)
      if (businessContext) {
        systemPrompt += businessContext;
      }
      
      const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
        { role: "system", content: systemPrompt }
      ];
      
      // Include last 6 messages of conversation history (same as before)
      for (const msg of conversationHistory.slice(-6)) {
        messages.push({
          role: msg.role,
          content: msg.content
        });
      }
      
      messages.push({ role: "user", content: userMessage });
      
      console.log(`[WhatsApp Auto-Reply] System prompt length: ${systemPrompt.length} chars`);
      console.log(`[WhatsApp Auto-Reply] Total messages in context: ${messages.length}`);
      
      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages,
        temperature: 0.7,
        max_tokens: 500, // Increased for more detailed responses when needed
      });
      
      return response.choices[0]?.message?.content || null;
      
    } catch (error) {
      console.error(`[WhatsApp Auto-Reply] OpenAI error:`, error);
      return null;
    }
  }

  private async sendWhatsAppMessage(
    settings: WhatsappSettings,
    recipientPhone: string,
    message: string,
    contextMessageId?: string
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      if (!settings.msg91AuthKey) {
        return { success: false, error: "MSG91 auth key not configured" };
      }
      
      if (!settings.msg91IntegratedNumberId) {
        return { success: false, error: "MSG91 integrated number ID not configured" };
      }
      
      const cleanPhone = recipientPhone.replace(/\D/g, "");
      
      // MSG91 session message API uses query parameters (per official docs)
      // Endpoint: https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/
      const params: Record<string, string> = {
        integrated_number: settings.msg91IntegratedNumberId,
        recipient_number: cleanPhone,
        content_type: "text",
        text: message
      };
      
      // Add context message_id if provided (for replying to specific messages)
      // Try multiple parameter variations that MSG91 might accept
      if (contextMessageId) {
        // Clean the UUID - remove the "_hello" suffix that MSG91 adds
        const cleanUuid = contextMessageId.replace(/_hello$/, '');
        params.message_id = cleanUuid;
      }
      
      const urlParams = new URLSearchParams(params);
      const url = `https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/?${urlParams.toString()}`;
      
      console.log(`[WhatsApp Auto-Reply] Sending to MSG91:`, {
        integrated_number: settings.msg91IntegratedNumberId,
        recipient_number: cleanPhone,
        content_type: "text",
        message_id: params.message_id || 'none',
        text: message.substring(0, 50) + (message.length > 50 ? '...' : '')
      });
      
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "accept": "application/json",
          "authkey": settings.msg91AuthKey,
          "content-type": "application/json"
        }
      });
      
      const responseData = await response.json();
      console.log(`[WhatsApp Auto-Reply] MSG91 response:`, responseData);
      
      if (responseData.status === 'fail' || responseData.hasError) {
        return { 
          success: false, 
          error: responseData.errors || responseData.message || `MSG91 error: ${response.status}` 
        };
      }
      
      return { 
        success: true, 
        messageId: responseData.data?.id || responseData.message_id 
      };
      
    } catch (error) {
      console.error(`[WhatsApp Auto-Reply] Send error:`, error);
      return { 
        success: false, 
        error: error instanceof Error ? error.message : "Failed to send message" 
      };
    }
  }

  private async storeOutgoingMessage(
    businessAccountId: string,
    recipientPhone: string,
    message: string
  ): Promise<void> {
    try {
      const outgoingMessage: InsertWhatsappLead = {
        businessAccountId,
        senderPhone: recipientPhone,
        rawMessage: message,
        status: "message_only",
        direction: "outgoing",
        receivedAt: new Date()
      };
      
      await db.insert(whatsappLeads).values(outgoingMessage);
      console.log(`[WhatsApp Auto-Reply] Stored outgoing message for ${recipientPhone}`);
      
    } catch (error) {
      console.error(`[WhatsApp Auto-Reply] Failed to store outgoing message:`, error);
    }
  }

  async sendInteractiveButtons(
    settings: WhatsappSettings,
    recipientPhone: string,
    bodyText: string,
    buttons: { id: string; title: string }[]
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      if (!settings.msg91AuthKey || !settings.msg91IntegratedNumberId) {
        return { success: false, error: "MSG91 credentials not configured" };
      }

      const cleanPhone = recipientPhone.replace(/\D/g, "");
      
      const payload = {
        recipient_number: cleanPhone,
        integrated_number: settings.msg91IntegratedNumberId,
        content_type: "interactive",
        interactive: {
          type: "button",
          body: { text: bodyText },
          action: {
            buttons: buttons.slice(0, 3).map(btn => ({
              type: "reply",
              reply: {
                id: btn.id,
                title: btn.title.substring(0, 20)
              }
            }))
          }
        }
      };

      const url = "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/";

      console.log(`[WhatsApp Flow] Sending interactive buttons to ${cleanPhone}`);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "accept": "application/json",
          "authkey": settings.msg91AuthKey,
          "content-type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      const responseData = await response.json();
      console.log(`[WhatsApp Flow] MSG91 response:`, responseData);

      if (responseData.status === 'fail' || responseData.hasError) {
        return { 
          success: false, 
          error: responseData.errors || responseData.message || `MSG91 error: ${response.status}` 
        };
      }

      await this.storeOutgoingMessage(
        settings.businessAccountId,
        recipientPhone,
        bodyText
      );

      return { 
        success: true, 
        messageId: responseData.data?.id || responseData.message_id 
      };

    } catch (error) {
      console.error(`[WhatsApp Flow] Send buttons error:`, error);
      return { 
        success: false, 
        error: error instanceof Error ? error.message : "Failed to send buttons" 
      };
    }
  }

  async sendInteractiveList(
    settings: WhatsappSettings,
    recipientPhone: string,
    bodyText: string,
    buttonText: string,
    sections: { title: string; rows: { id: string; title: string; description?: string }[] }[]
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      if (!settings.msg91AuthKey || !settings.msg91IntegratedNumberId) {
        return { success: false, error: "MSG91 credentials not configured" };
      }

      const cleanPhone = recipientPhone.replace(/\D/g, "");
      
      const payload = {
        recipient_number: cleanPhone,
        integrated_number: settings.msg91IntegratedNumberId,
        content_type: "interactive",
        interactive: {
          type: "list",
          body: { text: bodyText },
          action: {
            button: buttonText.substring(0, 20),
            sections: sections.map(section => ({
              title: section.title.substring(0, 24),
              rows: section.rows.slice(0, 10).map(row => ({
                id: row.id,
                title: row.title.substring(0, 24),
                description: row.description?.substring(0, 72)
              }))
            }))
          }
        }
      };

      const url = "https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/";

      console.log(`[WhatsApp Flow] Sending interactive list to ${cleanPhone}`);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "accept": "application/json",
          "authkey": settings.msg91AuthKey,
          "content-type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      const responseData = await response.json();
      console.log(`[WhatsApp Flow] MSG91 response:`, responseData);

      if (responseData.status === 'fail' || responseData.hasError) {
        return { 
          success: false, 
          error: responseData.errors || responseData.message || `MSG91 error: ${response.status}` 
        };
      }

      await this.storeOutgoingMessage(
        settings.businessAccountId,
        recipientPhone,
        bodyText
      );

      return { 
        success: true, 
        messageId: responseData.data?.id || responseData.message_id 
      };

    } catch (error) {
      console.error(`[WhatsApp Flow] Send list error:`, error);
      return { 
        success: false, 
        error: error instanceof Error ? error.message : "Failed to send list" 
      };
    }
  }

  async sendFlowResponse(
    settings: WhatsappSettings,
    recipientPhone: string,
    response: {
      type: "text" | "buttons" | "list";
      text: string;
      buttons?: { id: string; title: string }[];
      sections?: { title: string; rows: { id: string; title: string; description?: string }[] }[];
      buttonText?: string;
    }
  ): Promise<{ success: boolean; error?: string }> {
    switch (response.type) {
      case "buttons":
        if (response.buttons && response.buttons.length > 0) {
          return await this.sendInteractiveButtons(
            settings,
            recipientPhone,
            response.text,
            response.buttons
          );
        }
        break;

      case "list":
        if (response.sections && response.sections.length > 0) {
          return await this.sendInteractiveList(
            settings,
            recipientPhone,
            response.text,
            response.buttonText || "Select",
            response.sections
          );
        }
        break;

      case "text":
      default:
        return await this.sendWhatsAppMessage(
          settings,
          recipientPhone,
          response.text
        );
    }

    return await this.sendWhatsAppMessage(settings, recipientPhone, response.text);
  }
}

export const whatsappAutoReplyService = new WhatsappAutoReplyService();
