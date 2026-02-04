import OpenAI from "openai";
import { db } from "../db";
import { 
  whatsappSettings, 
  whatsappLeads, 
  whatsappLeadAttachments, 
  whatsappLeadFields,
  businessAccounts,
  type InsertWhatsappLead,
  type InsertWhatsappLeadAttachment,
  type InsertWhatsappLeadField,
  type WhatsappSettings,
  type WhatsappLead,
  type WhatsappLeadField
} from "@shared/schema";
import { eq, ne, sql, and, asc, desc } from "drizzle-orm";
import { r2Storage } from "./r2StorageService";

interface ExtractedLeadInfo {
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  loan_amount: number | null;
  loan_type: string | null;
  address: string | null;
  notes: string | null;
}

interface MSG91TextMessage {
  type: "text";
  payload: {
    id: string;
    source: string;
    type: "text";
    text: {
      body: string;
    };
    timestamp: string;
  };
}

interface MSG91MediaMessage {
  type: "message";
  payload: {
    id: string;
    source: string;
    type: "image" | "document";
    image?: {
      id: string;
      mime_type: string;
      caption?: string;
    };
    document?: {
      id: string;
      mime_type: string;
      filename?: string;
      caption?: string;
    };
    timestamp: string;
  };
}

type MSG91Message = MSG91TextMessage | MSG91MediaMessage;

export class WhatsappService {
  private openai: OpenAI | null = null;

  constructor() {
    if (process.env.OPENAI_API_KEY) {
      this.openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    }
  }

  async getSettings(businessAccountId: string): Promise<WhatsappSettings | null> {
    const [settings] = await db
      .select()
      .from(whatsappSettings)
      .where(eq(whatsappSettings.businessAccountId, businessAccountId))
      .limit(1);
    return settings || null;
  }

  async saveSettings(businessAccountId: string, data: Partial<WhatsappSettings>): Promise<WhatsappSettings> {
    const existing = await this.getSettings(businessAccountId);
    
    if (existing) {
      const [updated] = await db
        .update(whatsappSettings)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(whatsappSettings.businessAccountId, businessAccountId))
        .returning();
      return updated;
    } else {
      const [created] = await db
        .insert(whatsappSettings)
        .values({ businessAccountId, ...data })
        .returning();
      return created;
    }
  }

  async extractLeadInfo(messageText: string, businessAccountId: string, customPrompt?: string): Promise<ExtractedLeadInfo> {
    // Fetch OpenAI API key from business account
    const [account] = await db
      .select({ openaiApiKey: businessAccounts.openaiApiKey })
      .from(businessAccounts)
      .where(eq(businessAccounts.id, businessAccountId))
      .limit(1);

    const apiKey = account?.openaiApiKey;
    
    if (!apiKey) {
      console.warn(`[WhatsApp] OpenAI API key not configured for business account ${businessAccountId}`);
      return {
        customer_name: null,
        customer_phone: null,
        customer_email: null,
        loan_amount: null,
        loan_type: null,
        address: null,
        notes: null,
      };
    }

    const openaiClient = new OpenAI({ apiKey });

    // Get configured lead fields for this business
    const enabledFields = await this.getEnabledLeadFields(businessAccountId);
    
    // Build dynamic field descriptions for the prompt
    const fieldDescriptions = enabledFields.map(field => {
      let description = `- ${field.fieldKey}: `;
      switch (field.fieldType) {
        case 'phone':
          description += `Phone number (10 digits, remove +91 or 0 prefix)`;
          break;
        case 'email':
          description += `Email address`;
          break;
        case 'currency':
          description += `Numeric amount in INR (convert L=Lakhs, e.g., 5L = 500000; Cr=Crores, e.g., 1Cr = 10000000)`;
          break;
        case 'number':
          description += `Numeric value`;
          break;
        default:
          description += field.fieldLabel;
      }
      return description;
    }).join('\n');

    const defaultPrompt = `You are a lead extraction assistant. Extract customer details from the following WhatsApp message.

Return a JSON object with these fields (use null if not found):
${fieldDescriptions}
- notes: Any additional relevant info not captured above

Be smart about extracting information even if it's not perfectly formatted.
For example:
- "Customer name Ravi, ph 9876543210" should extract name and phone
- "Need 10 lac home loan" should extract loan_amount as 1000000 and loan_type as "Home"
- Names like "Mr. Sharma" or "Priya ji" should be cleaned to just the name`;

    const prompt = customPrompt || defaultPrompt;

    try {
      const response = await openaiClient.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: `Message: "${messageText}"` }
        ],
        response_format: { type: "json_object" },
        temperature: 0.1,
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error("No content in OpenAI response");
      }

      const extracted = JSON.parse(content) as ExtractedLeadInfo;
      return extracted;
    } catch (error) {
      console.error("Error extracting lead info:", error);
      return {
        customer_name: null,
        customer_phone: null,
        customer_email: null,
        loan_amount: null,
        loan_type: null,
        address: null,
        notes: null,
      };
    }
  }

  async processTextMessage(
    businessAccountId: string,
    messageId: string,
    senderPhone: string,
    messageText: string,
    senderName?: string
  ): Promise<WhatsappLead | null> {
    const settings = await this.getSettings(businessAccountId);
    const customPrompt = settings?.customPrompt || undefined;

    // Check if lead capture is enabled
    const leadCaptureEnabled = settings?.leadCaptureEnabled !== "false";
    
    // Extract lead info from message
    const extracted = await this.extractLeadInfo(messageText, businessAccountId, customPrompt);

    // Determine if this message qualifies as a lead
    let isQualifiedLead = leadCaptureEnabled;
    let skipReason = "";

    if (leadCaptureEnabled) {
      // Get configured lead fields and count how many were extracted
      const enabledFields = await this.getEnabledLeadFields(businessAccountId);
      
      let extractedFieldCount = 0;
      for (const field of enabledFields) {
        if (field.fieldKey === 'customer_name' && extracted.customer_name) extractedFieldCount++;
        else if (field.fieldKey === 'customer_phone' && extracted.customer_phone) extractedFieldCount++;
        else if (field.fieldKey === 'customer_email' && extracted.customer_email) extractedFieldCount++;
        else if (field.fieldKey === 'loan_amount' && extracted.loan_amount) extractedFieldCount++;
        else if ((extracted as any)[field.fieldKey]) extractedFieldCount++;
      }

      // At least 1 enabled field must be extracted for it to qualify as a lead
      if (extractedFieldCount < 1) {
        isQualifiedLead = false;
        skipReason = `no enabled fields extracted from message`;
      }
    } else {
      skipReason = "lead capture disabled";
    }

    // Always store the message for conversation history, but use different status
    const leadData: InsertWhatsappLead = {
      businessAccountId,
      whatsappMessageId: messageId,
      senderPhone,
      senderName: senderName || null,
      rawMessage: messageText,
      customerName: extracted.customer_name || senderName || null,
      customerPhone: extracted.customer_phone,
      customerEmail: extracted.customer_email,
      loanAmount: extracted.loan_amount?.toString() || null,
      loanType: extracted.loan_type,
      address: extracted.address,
      notes: extracted.notes,
      extractedData: extracted as any,
      status: isQualifiedLead ? "new" : "message_only", // 'message_only' = stored for history but not a qualified lead
      receivedAt: new Date(),
    };

    const [lead] = await db.insert(whatsappLeads).values(leadData).returning();
    
    if (isQualifiedLead) {
      console.log(`[WhatsApp] Lead created: ${lead.id}`);
      return lead;
    } else {
      console.log(`[WhatsApp] Message stored (${skipReason}): ${lead.id}`);
      return null; // Return null to indicate no qualified lead, but message is stored
    }
  }

  async downloadAndSaveMedia(
    leadId: string,
    businessAccountId: string,
    mediaId: string,
    mediaType: "image" | "document",
    mimeType: string,
    caption?: string,
    filename?: string,
    msg91AuthKey?: string
  ): Promise<void> {
    if (!msg91AuthKey) {
      console.warn("MSG91 auth key not provided, skipping media download");
      return;
    }

    try {
      const mediaUrlResponse = await fetch(
        `https://api.msg91.com/api/v5/whatsapp/getMediaByID?media_id=${mediaId}`,
        {
          headers: {
            authkey: msg91AuthKey,
          },
        }
      );

      if (!mediaUrlResponse.ok) {
        console.error("Failed to get media URL from MSG91:", await mediaUrlResponse.text());
        return;
      }

      const mediaData = await mediaUrlResponse.json() as { url?: string };
      const mediaUrl = mediaData.url;

      if (!mediaUrl) {
        console.error("No media URL in MSG91 response");
        return;
      }

      const extension = mimeType.split("/")[1] || "bin";
      const savedFilename = filename || `${mediaId}.${extension}`;

      const fileResponse = await fetch(mediaUrl);
      if (!fileResponse.ok) {
        console.error("Failed to download media file:", await fileResponse.text());
        return;
      }

      const arrayBuffer = await fileResponse.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      // Upload to R2 storage
      const r2Folder = `whatsapp/${leadId}`;
      const r2Result = await r2Storage.uploadFile(
        buffer,
        savedFilename,
        r2Folder,
        mimeType,
        businessAccountId
      );

      if (!r2Result.success) {
        console.error("Failed to upload media to R2:", r2Result.error);
        return;
      }

      const fileType = mediaType === "image" ? "image" : "pdf";

      const attachmentData: InsertWhatsappLeadAttachment = {
        leadId,
        businessAccountId,
        fileName: savedFilename,
        fileType,
        mimeType,
        fileSize: buffer.length,
        filePath: r2Result.url || '', // Store R2 URL instead of local path
        mediaId,
        mediaUrl,
        caption,
      };

      await db.insert(whatsappLeadAttachments).values(attachmentData);
      console.log(`Saved attachment to R2: ${savedFilename} for lead ${leadId}, URL: ${r2Result.url}`);
    } catch (error) {
      console.error("Error downloading media:", error);
    }
  }

  async downloadAndSaveMediaFromUrl(
    leadId: string,
    businessAccountId: string,
    mediaUrl: string,
    mediaType: "image" | "document",
    filename?: string,
    caption?: string
  ): Promise<void> {
    try {
      const urlParts = new URL(mediaUrl);
      const pathParts = urlParts.pathname.split('/');
      const urlFilename = pathParts[pathParts.length - 1] || `media_${Date.now()}`;
      
      const extension = urlFilename.includes('.') 
        ? urlFilename.split('.').pop() 
        : (mediaType === "image" ? "jpg" : "pdf");
      
      const savedFilename = filename || urlFilename || `${mediaType}_${Date.now()}.${extension}`;

      const fileResponse = await fetch(mediaUrl);
      if (!fileResponse.ok) {
        console.error("Failed to download media file from URL:", await fileResponse.text());
        return;
      }

      const arrayBuffer = await fileResponse.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const mimeType = fileResponse.headers.get('content-type') || 
        (mediaType === "image" ? "image/jpeg" : "application/pdf");
      const fileType = mediaType === "image" ? "image" : "pdf";

      // Upload to R2 storage (uploadFile adds businessAccountId to key when provided)
      const r2Folder = `whatsapp/${leadId}`;
      const r2Result = await r2Storage.uploadFile(
        buffer,
        savedFilename,
        r2Folder,
        mimeType,
        businessAccountId
      );

      if (!r2Result.success) {
        console.error("Failed to upload media to R2:", r2Result.error);
        return;
      }

      const attachmentData: InsertWhatsappLeadAttachment = {
        leadId,
        businessAccountId,
        fileName: savedFilename,
        fileType,
        mimeType,
        fileSize: buffer.length,
        filePath: r2Result.url || '', // Store R2 URL instead of local path
        mediaUrl,
        caption,
      };

      await db.insert(whatsappLeadAttachments).values(attachmentData);
      console.log(`Saved attachment to R2: ${savedFilename} for lead ${leadId}, URL: ${r2Result.url}`);
    } catch (error) {
      console.error("Error downloading media from URL:", error);
    }
  }

  async getLeads(
    businessAccountId: string,
    options: {
      limit?: number;
      offset?: number;
      status?: string;
      search?: string;
      includeMessageOnly?: boolean; // If true, include 'message_only' status entries
    } = {}
  ): Promise<{ leads: WhatsappLead[]; total: number }> {
    const { limit = 20, offset = 0, status, search, includeMessageOnly = false } = options;

    // Build where conditions - filter out 'message_only' entries unless explicitly requested
    const whereConditions = [eq(whatsappLeads.businessAccountId, businessAccountId)];
    
    if (!includeMessageOnly && !status) {
      // Exclude 'message_only' status entries from leads list by default
      whereConditions.push(ne(whatsappLeads.status, "message_only"));
    }
    
    if (status) {
      whereConditions.push(eq(whatsappLeads.status, status));
    }

    const leads = await db
      .select()
      .from(whatsappLeads)
      .where(and(...whereConditions))
      .orderBy(desc(whatsappLeads.receivedAt))
      .limit(limit)
      .offset(offset);

    const [countResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(whatsappLeads)
      .where(and(...whereConditions));

    return {
      leads,
      total: Number(countResult?.count ?? 0),
    };
  }

  async getLeadById(leadId: string, businessAccountId: string): Promise<WhatsappLead | null> {
    const [lead] = await db
      .select()
      .from(whatsappLeads)
      .where(eq(whatsappLeads.id, leadId))
      .limit(1);

    if (lead && lead.businessAccountId !== businessAccountId) {
      return null;
    }

    return lead || null;
  }

  async findLeadByCustomerPhone(businessAccountId: string, customerPhone: string): Promise<WhatsappLead | null> {
    // Normalize phone number (remove spaces, dashes, etc.)
    const normalizedPhone = customerPhone.replace(/[\s\-\(\)]/g, '');
    
    // Try to find a lead where customerPhone matches (could be with or without country code)
    // Search all leads regardless of status, most recent first
    const leads = await db
      .select()
      .from(whatsappLeads)
      .where(eq(whatsappLeads.businessAccountId, businessAccountId))
      .orderBy(desc(whatsappLeads.createdAt))
      .limit(200);
    
    // Find a lead where customerPhone ends with the normalized phone (to handle country code variations)
    for (const lead of leads) {
      if (lead.customerPhone) {
        const leadPhone = lead.customerPhone.replace(/[\s\-\(\)]/g, '');
        // Match if the phone ends with the search phone or vice versa
        if (leadPhone.endsWith(normalizedPhone) || normalizedPhone.endsWith(leadPhone)) {
          return lead;
        }
      }
    }
    
    return null;
  }

  async findMostRecentLeadBySender(businessAccountId: string, senderPhone: string): Promise<WhatsappLead | null> {
    // Find the most recent lead from this sender phone
    const [lead] = await db
      .select()
      .from(whatsappLeads)
      .where(
        and(
          eq(whatsappLeads.businessAccountId, businessAccountId),
          eq(whatsappLeads.senderPhone, senderPhone)
        )
      )
      .orderBy(desc(whatsappLeads.createdAt))
      .limit(1);
    
    return lead || null;
  }

  async createMinimalLead(businessAccountId: string, senderPhone: string, message: string): Promise<WhatsappLead> {
    // Create a minimal lead entry to ensure attachments are always saved
    const [lead] = await db
      .insert(whatsappLeads)
      .values({
        businessAccountId,
        senderPhone,
        message,
        status: 'message_only', // Mark as message_only since it didn't qualify as a full lead
      })
      .returning();
    
    return lead;
  }

  async getLeadAttachments(leadId: string) {
    return await db
      .select()
      .from(whatsappLeadAttachments)
      .where(eq(whatsappLeadAttachments.leadId, leadId));
  }

  async updateLeadStatus(leadId: string, status: string): Promise<WhatsappLead | null> {
    const [updated] = await db
      .update(whatsappLeads)
      .set({ status, updatedAt: new Date() })
      .where(eq(whatsappLeads.id, leadId))
      .returning();
    return updated || null;
  }

  async updateLeadWithFlowData(
    businessAccountId: string,
    senderPhone: string,
    collectedData: Record<string, any>
  ): Promise<WhatsappLead | null> {
    const [existingLead] = await db
      .select()
      .from(whatsappLeads)
      .where(
        and(
          eq(whatsappLeads.businessAccountId, businessAccountId),
          eq(whatsappLeads.senderPhone, senderPhone)
        )
      )
      .orderBy(desc(whatsappLeads.createdAt))
      .limit(1);

    if (!existingLead) {
      console.log(`[WhatsApp] No existing lead found for ${normalizedPhone} to update with flow data`);
      return null;
    }

    const currentExtractedData = (existingLead.extractedData as Record<string, any>) || {};
    const mergedData = { ...currentExtractedData, ...collectedData };

    const [updated] = await db
      .update(whatsappLeads)
      .set({ 
        extractedData: mergedData as any,
        status: existingLead.status === "message_only" ? "new" : existingLead.status,
        updatedAt: new Date() 
      })
      .where(eq(whatsappLeads.id, existingLead.id))
      .returning();

    console.log(`[WhatsApp] Updated lead ${existingLead.id} with flow collected data:`, collectedData);
    return updated || null;
  }

  async findBusinessByWebhookSecret(webhookSecret: string): Promise<string | null> {
    const [settings] = await db
      .select()
      .from(whatsappSettings)
      .where(eq(whatsappSettings.webhookSecret, webhookSecret))
      .limit(1);

    return settings?.businessAccountId || null;
  }

  async findBusinessByWhatsappNumber(whatsappNumber: string): Promise<string | null> {
    const [settings] = await db
      .select()
      .from(whatsappSettings)
      .where(eq(whatsappSettings.whatsappNumber, whatsappNumber))
      .limit(1);

    return settings?.businessAccountId || null;
  }

  generateWebhookSecret(): string {
    return `whsec_${Math.random().toString(36).substring(2, 15)}${Math.random().toString(36).substring(2, 15)}`;
  }

  async testConnection(msg91AuthKey: string): Promise<{ success: boolean; message: string }> {
    if (!msg91AuthKey) {
      return { success: false, message: "MSG91 Auth Key is required" };
    }

    try {
      const response = await fetch(
        `https://control.msg91.com/api/balance.php?authkey=${encodeURIComponent(msg91AuthKey)}&type=4`,
        {
          method: "GET",
        }
      );

      const responseText = await response.text();
      console.log("MSG91 balance check response:", responseText);

      if (response.status === 401 || response.status === 403) {
        return { success: false, message: "Invalid MSG91 Auth Key - authentication failed" };
      }

      if (responseText.toLowerCase().includes("invalid") || responseText.toLowerCase().includes("error")) {
        return { success: false, message: "Invalid MSG91 Auth Key" };
      }

      if (!response.ok) {
        console.error("MSG91 API error status:", response.status);
        return { 
          success: false, 
          message: `MSG91 API error: ${response.status}`
        };
      }

      return { 
        success: true, 
        message: "Successfully connected to MSG91" 
      };
    } catch (error: any) {
      console.error("MSG91 connection test error:", error);
      return { 
        success: false, 
        message: `Connection failed: ${error.message || "Unknown error"}` 
      };
    }
  }

  async getConversations(
    businessAccountId: string,
    options: {
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ conversations: ConversationSummary[]; total: number }> {
    const { limit = 20, offset = 0 } = options;

    // Use window functions to detect 24-hour gaps and create session groups
    // A new session starts when there's a 24+ hour gap from the previous message
    const conversationsResult = await db.execute(sql`
      WITH message_sessions AS (
        SELECT 
          id,
          sender_phone,
          sender_name,
          received_at,
          LAG(received_at) OVER (PARTITION BY sender_phone ORDER BY received_at) as prev_received_at,
          CASE 
            WHEN LAG(received_at) OVER (PARTITION BY sender_phone ORDER BY received_at) IS NULL 
              OR received_at - LAG(received_at) OVER (PARTITION BY sender_phone ORDER BY received_at) >= INTERVAL '24 hours'
            THEN 1 
            ELSE 0 
          END as is_new_session
        FROM whatsapp_leads
        WHERE business_account_id = ${businessAccountId}
        AND sender_phone IS NOT NULL
      ),
      session_groups AS (
        SELECT 
          *,
          SUM(is_new_session) OVER (PARTITION BY sender_phone ORDER BY received_at) as session_id
        FROM message_sessions
      )
      SELECT 
        sender_phone,
        session_id,
        MAX(NULLIF(sender_name, '')) as sender_name,
        COUNT(*) as message_count,
        MAX(received_at) as last_message_at,
        MIN(received_at) as first_message_at
      FROM session_groups
      GROUP BY sender_phone, session_id
      ORDER BY MAX(received_at) DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `);

    const countResult = await db.execute(sql`
      WITH message_sessions AS (
        SELECT 
          sender_phone,
          received_at,
          CASE 
            WHEN LAG(received_at) OVER (PARTITION BY sender_phone ORDER BY received_at) IS NULL 
              OR received_at - LAG(received_at) OVER (PARTITION BY sender_phone ORDER BY received_at) >= INTERVAL '24 hours'
            THEN 1 
            ELSE 0 
          END as is_new_session
        FROM whatsapp_leads
        WHERE business_account_id = ${businessAccountId}
        AND sender_phone IS NOT NULL
      ),
      session_groups AS (
        SELECT 
          sender_phone,
          SUM(is_new_session) OVER (PARTITION BY sender_phone ORDER BY received_at) as session_id
        FROM message_sessions
      )
      SELECT COUNT(DISTINCT sender_phone || '-' || session_id) as total
      FROM session_groups
    `);

    return {
      conversations: conversationsResult.rows as unknown as ConversationSummary[],
      total: Number((countResult.rows[0] as any)?.total || 0),
    };
  }

  async getConversationMessages(
    businessAccountId: string,
    senderPhone: string,
    sessionStart?: string,
    sessionEnd?: string
  ): Promise<{ messages: (WhatsappLead & { attachments?: any[] })[]; senderName: string | null }> {
    // If session bounds provided, filter messages to that session window
    let messages;
    if (sessionStart && sessionEnd) {
      messages = await db
        .select()
        .from(whatsappLeads)
        .where(
          and(
            eq(whatsappLeads.businessAccountId, businessAccountId),
            eq(whatsappLeads.senderPhone, senderPhone),
            sql`${whatsappLeads.receivedAt} >= ${sessionStart}::timestamp`,
            sql`${whatsappLeads.receivedAt} <= ${sessionEnd}::timestamp`
          )
        )
        .orderBy(asc(whatsappLeads.receivedAt));
    } else {
      messages = await db
        .select()
        .from(whatsappLeads)
        .where(
          and(
            eq(whatsappLeads.businessAccountId, businessAccountId),
            eq(whatsappLeads.senderPhone, senderPhone)
          )
        )
        .orderBy(asc(whatsappLeads.receivedAt));
    }

    const senderName = messages[0]?.senderName || null;

    // Get all lead IDs to fetch attachments
    const leadIds = messages.map(m => m.id);
    
    // Fetch attachments for all messages
    let attachmentsByLeadId: Record<string, any[]> = {};
    if (leadIds.length > 0) {
      const attachments = await db
        .select()
        .from(whatsappLeadAttachments)
        .where(sql`${whatsappLeadAttachments.leadId} IN (${sql.join(leadIds.map(id => sql`${id}`), sql`, `)})`);
      
      for (const att of attachments) {
        if (!attachmentsByLeadId[att.leadId]) {
          attachmentsByLeadId[att.leadId] = [];
        }
        attachmentsByLeadId[att.leadId].push(att);
      }
    }

    // Attach attachments to each message
    const messagesWithAttachments = messages.map(msg => ({
      ...msg,
      attachments: attachmentsByLeadId[msg.id] || []
    }));

    return {
      messages: messagesWithAttachments,
      senderName,
    };
  }

  // Lead Fields Management
  async getLeadFields(businessAccountId: string): Promise<WhatsappLeadField[]> {
    let fields = await db
      .select()
      .from(whatsappLeadFields)
      .where(eq(whatsappLeadFields.businessAccountId, businessAccountId))
      .orderBy(asc(whatsappLeadFields.displayOrder));

    // If no fields exist, create default fields
    if (fields.length === 0) {
      await this.createDefaultLeadFields(businessAccountId);
      fields = await db
        .select()
        .from(whatsappLeadFields)
        .where(eq(whatsappLeadFields.businessAccountId, businessAccountId))
        .orderBy(asc(whatsappLeadFields.displayOrder));
    }

    return fields;
  }

  async createDefaultLeadFields(businessAccountId: string): Promise<void> {
    const defaultFields = [
      { fieldKey: "customer_name", fieldLabel: "Customer Name", fieldType: "text", isDefault: true, isEnabled: true, displayOrder: 0 },
      { fieldKey: "customer_phone", fieldLabel: "Phone Number", fieldType: "phone", isDefault: true, isEnabled: true, displayOrder: 1 },
      { fieldKey: "customer_email", fieldLabel: "Email Address", fieldType: "email", isDefault: true, isEnabled: true, displayOrder: 2 },
    ];

    for (const field of defaultFields) {
      await db.insert(whatsappLeadFields).values({
        businessAccountId,
        ...field,
      });
    }
  }

  async createLeadField(
    businessAccountId: string,
    data: { fieldKey: string; fieldLabel: string; fieldType: string; isRequired: boolean; isEnabled: boolean }
  ): Promise<WhatsappLeadField> {
    // Get the max display order
    const maxOrder = await db
      .select({ maxOrder: sql<number>`COALESCE(MAX(display_order), 0)` })
      .from(whatsappLeadFields)
      .where(eq(whatsappLeadFields.businessAccountId, businessAccountId));

    const [field] = await db
      .insert(whatsappLeadFields)
      .values({
        businessAccountId,
        fieldKey: data.fieldKey.toLowerCase().replace(/\s+/g, "_"),
        fieldLabel: data.fieldLabel,
        fieldType: data.fieldType,
        isRequired: data.isRequired,
        isEnabled: data.isEnabled,
        isDefault: false,
        displayOrder: (maxOrder[0]?.maxOrder || 0) + 1,
      })
      .returning();

    return field;
  }

  async updateLeadField(
    businessAccountId: string,
    fieldId: string,
    data: { fieldLabel?: string; fieldType?: string; isRequired?: boolean; isEnabled?: boolean }
  ): Promise<WhatsappLeadField | null> {
    const updateData: Partial<WhatsappLeadField> = {};
    if (data.fieldLabel !== undefined) updateData.fieldLabel = data.fieldLabel;
    if (data.fieldType !== undefined) updateData.fieldType = data.fieldType;
    if (data.isRequired !== undefined) updateData.isRequired = data.isRequired;
    if (data.isEnabled !== undefined) updateData.isEnabled = data.isEnabled;

    const [field] = await db
      .update(whatsappLeadFields)
      .set(updateData)
      .where(
        and(
          eq(whatsappLeadFields.id, fieldId),
          eq(whatsappLeadFields.businessAccountId, businessAccountId)
        )
      )
      .returning();

    return field || null;
  }

  async deleteLeadField(businessAccountId: string, fieldId: string): Promise<void> {
    // Only allow deleting non-default fields
    await db
      .delete(whatsappLeadFields)
      .where(
        and(
          eq(whatsappLeadFields.id, fieldId),
          eq(whatsappLeadFields.businessAccountId, businessAccountId),
          eq(whatsappLeadFields.isDefault, false)
        )
      );
  }

  async getEnabledLeadFields(businessAccountId: string): Promise<WhatsappLeadField[]> {
    const fields = await this.getLeadFields(businessAccountId);
    return fields.filter(f => f.isEnabled);
  }
}

interface ConversationSummary {
  sender_phone: string;
  session_id: number;
  sender_name: string | null;
  message_count: number;
  last_message_at: Date;
  first_message_at: Date;
}

export const whatsappService = new WhatsappService();
