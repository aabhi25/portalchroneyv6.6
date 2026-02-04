import { db } from "../db";
import { urgencyOfferSettings, urgencyOffers, conversations, messages, businessAccounts, leads } from "@shared/schema";
import { eq, and, desc, gte, or, sql } from "drizzle-orm";
import OpenAI from "openai";
import { randomBytes } from "crypto";

async function getOpenAIForBusiness(businessAccountId: string): Promise<OpenAI | null> {
  const businessAccount = await db.query.businessAccounts.findFirst({
    where: eq(businessAccounts.id, businessAccountId)
  });
  
  const apiKey = businessAccount?.openaiApiKey || process.env.OPENAI_API_KEY;
  
  if (!apiKey) {
    console.error('[UrgencyOffer] No OpenAI API key available for business:', businessAccountId);
    return null;
  }
  
  return new OpenAI({ apiKey });
}

export interface PurchaseIntentResult {
  hasHighIntent: boolean;
  confidence: number;
  triggerMessage: string | null;
  signals: string[];
}

export async function detectPurchaseIntent(
  businessAccountId: string,
  conversationHistory: Array<{ role: string; content: string }>,
  threshold: number = 70
): Promise<PurchaseIntentResult> {
  if (conversationHistory.length === 0) {
    return { hasHighIntent: false, confidence: 0, triggerMessage: null, signals: [] };
  }

  const openai = await getOpenAIForBusiness(businessAccountId);
  if (!openai) {
    return { hasHighIntent: false, confidence: 0, triggerMessage: null, signals: [] };
  }

  const recentMessages = conversationHistory.slice(-10);
  const conversationText = recentMessages
    .map((m) => `${m.role === 'user' ? 'Customer' : 'Assistant'}: ${m.content}`)
    .join('\n');

  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You are an AI that analyzes customer conversations to detect purchase intent signals.
          
Analyze the conversation and identify if the customer shows HIGH PURCHASE INTENT. Look for:
- Questions about pricing, costs, or payment plans
- Asking about discounts, offers, or deals
- Requesting a demo, trial, or quote
- Comparing options or asking "which one should I choose"
- Questions about availability, delivery, or shipping
- Asking about features that indicate serious consideration
- Phrases like "I'm interested", "I want to buy", "I'm looking for", "I need"
- Questions about warranty, returns, or support (post-purchase concerns)

Respond with a JSON object:
{
  "hasHighIntent": boolean,
  "confidence": number (0-100),
  "signals": ["list of detected signals"],
  "triggerMessage": "the specific customer message that shows highest intent, or null"
}`
        },
        {
          role: "user",
          content: `Analyze this conversation for purchase intent:\n\n${conversationText}`
        }
      ],
      temperature: 0.1,
      response_format: { type: "json_object" }
    });

    const result = JSON.parse(response.choices[0].message.content || '{}');
    
    return {
      hasHighIntent: result.hasHighIntent && result.confidence >= threshold,
      confidence: result.confidence || 0,
      triggerMessage: result.triggerMessage || null,
      signals: result.signals || []
    };
  } catch (error) {
    console.error('[UrgencyOffer] Error detecting purchase intent:', error);
    return { hasHighIntent: false, confidence: 0, triggerMessage: null, signals: [] };
  }
}

export async function getUrgencyOfferSettings(businessAccountId: string) {
  return await db.query.urgencyOfferSettings.findFirst({
    where: eq(urgencyOfferSettings.businessAccountId, businessAccountId)
  });
}

export async function upsertUrgencyOfferSettings(
  businessAccountId: string,
  settings: Partial<typeof urgencyOfferSettings.$inferInsert>
) {
  const existing = await getUrgencyOfferSettings(businessAccountId);
  
  if (existing) {
    const [updated] = await db.update(urgencyOfferSettings)
      .set({ ...settings, updatedAt: new Date() })
      .where(eq(urgencyOfferSettings.id, existing.id))
      .returning();
    return updated;
  } else {
    const [created] = await db.insert(urgencyOfferSettings)
      .values({ businessAccountId, ...settings })
      .returning();
    return created;
  }
}

export async function getActiveOffer(businessAccountId: string, visitorToken: string) {
  const now = new Date();
  
  return await db.query.urgencyOffers.findFirst({
    where: and(
      eq(urgencyOffers.businessAccountId, businessAccountId),
      eq(urgencyOffers.visitorToken, visitorToken),
      eq(urgencyOffers.status, 'active'),
      gte(urgencyOffers.countdownExpiresAt, now)
    ),
    orderBy: [desc(urgencyOffers.createdAt)]
  });
}

export async function getOfferByVisitorToken(businessAccountId: string, visitorToken: string) {
  return await db.query.urgencyOffers.findFirst({
    where: and(
      eq(urgencyOffers.businessAccountId, businessAccountId),
      eq(urgencyOffers.visitorToken, visitorToken)
    ),
    orderBy: [desc(urgencyOffers.createdAt)]
  });
}

function generateDiscountCode(): string {
  return 'SAVE' + randomBytes(4).toString('hex').toUpperCase();
}

export async function startUrgencyOffer(
  businessAccountId: string,
  visitorToken: string,
  conversationId: string | null,
  intentScore: number,
  triggerMessage: string | null
) {
  const settings = await getUrgencyOfferSettings(businessAccountId);
  if (!settings || !settings.isEnabled) {
    throw new Error('Urgency offers are not enabled');
  }

  const existingOffer = await getOfferByVisitorToken(businessAccountId, visitorToken);
  if (existingOffer) {
    // Only return active offer if it hasn't expired by time
    if (existingOffer.status === 'active') {
      const expiresAt = existingOffer.countdownExpiresAt;
      if (expiresAt && expiresAt.getTime() > Date.now()) {
        return existingOffer;
      }
      // Offer expired by time but status not updated - mark as expired and continue
      await db.update(urgencyOffers)
        .set({ status: 'expired', expiredAt: new Date() })
        .where(eq(urgencyOffers.id, existingOffer.id));
    }
    
    if (existingOffer.status === 'redeemed') {
      throw new Error('Offer already redeemed');
    }
    
    if (existingOffer.status === 'dismissed') {
      const dismissedAt = existingOffer.dismissedAt;
      if (dismissedAt) {
        const cooldownMs = settings.cooldownMinutes * 60 * 1000;
        if (Date.now() - dismissedAt.getTime() < cooldownMs) {
          throw new Error('Offer cooldown period not expired');
        }
      }
    }
  }

  let validConversationId: string | null = null;
  if (conversationId) {
    const conversation = await db.query.conversations.findFirst({
      where: eq(conversations.id, conversationId)
    });
    if (conversation) {
      validConversationId = conversationId;
    }
  }

  const countdownDurationMs = settings.countdownDurationMinutes * 60 * 1000;
  const countdownExpiresAt = new Date(Date.now() + countdownDurationMs);

  const [offer] = await db.insert(urgencyOffers)
    .values({
      businessAccountId,
      visitorToken,
      conversationId: validConversationId,
      countdownExpiresAt,
      discountType: settings.discountType,
      discountValue: settings.discountValue,
      discountCode: generateDiscountCode(),
      intentScore: intentScore.toString(),
      triggerMessage,
      status: 'active'
    })
    .returning();

  return offer;
}

export async function redeemUrgencyOffer(
  offerId: string,
  phoneNumber: string,
  phoneCountryCode?: string
) {
  const offer = await db.query.urgencyOffers.findFirst({
    where: eq(urgencyOffers.id, offerId)
  });

  if (!offer) {
    throw new Error('Offer not found');
  }

  if (offer.status !== 'active') {
    throw new Error(`Offer is ${offer.status}`);
  }

  if (new Date() > offer.countdownExpiresAt) {
    await db.update(urgencyOffers)
      .set({ status: 'expired', expiredAt: new Date() })
      .where(eq(urgencyOffers.id, offerId));
    throw new Error('Offer has expired');
  }

  const existingRedemption = await db.query.urgencyOffers.findFirst({
    where: and(
      eq(urgencyOffers.businessAccountId, offer.businessAccountId),
      eq(urgencyOffers.phoneNumber, phoneNumber),
      eq(urgencyOffers.status, 'redeemed')
    )
  });

  if (existingRedemption) {
    throw new Error('This phone number has already been used to redeem an offer');
  }

  const [updated] = await db.update(urgencyOffers)
    .set({
      status: 'redeemed',
      redeemedAt: new Date(),
      phoneNumber,
      phoneCountryCode
    })
    .where(eq(urgencyOffers.id, offerId))
    .returning();

  // Create a lead with the phone number and "Discount Availed" topic
  const fullPhoneNumber = phoneCountryCode 
    ? `${phoneCountryCode}${phoneNumber}` 
    : phoneNumber;
  
  try {
    await db.insert(leads).values({
      businessAccountId: offer.businessAccountId,
      phone: fullPhoneNumber,
      conversationId: offer.conversationId,
      topicsOfInterest: ["Discount Availed"],
    });
  } catch (error) {
    console.error('[UrgencyOffer] Failed to create lead from redeemed offer:', error);
  }

  return updated;
}

export async function dismissUrgencyOffer(offerId: string) {
  const [updated] = await db.update(urgencyOffers)
    .set({
      status: 'dismissed',
      dismissedAt: new Date()
    })
    .where(eq(urgencyOffers.id, offerId))
    .returning();

  return updated;
}

export async function checkAndTriggerUrgencyOffer(
  businessAccountId: string,
  visitorToken: string,
  conversationId: string,
  providedConversationHistory?: Array<{ role: string; content: string }>
): Promise<{ shouldTrigger: boolean; offer?: typeof urgencyOffers.$inferSelect; settings?: typeof urgencyOfferSettings.$inferSelect }> {
  const settings = await getUrgencyOfferSettings(businessAccountId);
  
  if (!settings || !settings.isEnabled) {
    return { shouldTrigger: false };
  }

  const existingOffer = await getOfferByVisitorToken(businessAccountId, visitorToken);
  
  if (existingOffer) {
    if (existingOffer.status === 'active') {
      const expiresAt = existingOffer.countdownExpiresAt;
      if (expiresAt && expiresAt.getTime() > Date.now()) {
        return { shouldTrigger: true, offer: existingOffer, settings };
      }
      // Offer expired by time but status not updated - mark as expired and continue to check if new offer should trigger
      await db.update(urgencyOffers)
        .set({ status: 'expired', expiredAt: new Date() })
        .where(eq(urgencyOffers.id, existingOffer.id));
    }
    if (existingOffer.status === 'redeemed') {
      return { shouldTrigger: false };
    }
    if (existingOffer.status === 'dismissed') {
      const dismissedAt = existingOffer.dismissedAt;
      if (dismissedAt) {
        const cooldownMs = settings.cooldownMinutes * 60 * 1000;
        if (Date.now() - dismissedAt.getTime() < cooldownMs) {
          return { shouldTrigger: false };
        }
      }
    }
  }

  let messageHistory: Array<{ role: string; content: string }>;
  
  if (providedConversationHistory && providedConversationHistory.length > 0) {
    // When conversation history is provided directly, use it as-is
    // This supports single-message intent detection
    messageHistory = providedConversationHistory;
  } else {
    // Fallback: fetch from database if no history provided
    const conversationMessages = await db.query.messages.findMany({
      where: eq(messages.conversationId, conversationId),
      orderBy: [desc(messages.createdAt)]
    });

    if (conversationMessages.length < settings.minMessagesBeforeTrigger) {
      return { shouldTrigger: false };
    }

    messageHistory = conversationMessages
      .reverse()
      .map(m => ({ role: m.role, content: m.content }));
  }

  const intentResult = await detectPurchaseIntent(businessAccountId, messageHistory, settings.intentThreshold);

  if (!intentResult.hasHighIntent) {
    return { shouldTrigger: false };
  }

  try {
    const offer = await startUrgencyOffer(
      businessAccountId,
      visitorToken,
      conversationId,
      intentResult.confidence,
      intentResult.triggerMessage
    );
    return { shouldTrigger: true, offer, settings };
  } catch (error) {
    console.error('[UrgencyOffer] Error starting offer:', error);
    return { shouldTrigger: false };
  }
}

export async function expireOldOffers() {
  const now = new Date();
  
  await db.update(urgencyOffers)
    .set({ status: 'expired', expiredAt: now })
    .where(and(
      eq(urgencyOffers.status, 'active'),
      sql`${urgencyOffers.countdownExpiresAt} <= ${now}`
    ));
}
