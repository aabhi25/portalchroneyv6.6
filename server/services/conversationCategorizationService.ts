import OpenAI from "openai";
import { db } from "../db";
import { conversations, messages } from "@shared/schema";
import { eq, and, isNull, desc, sql } from "drizzle-orm";

const CATEGORY_DEFINITIONS = {
  spam: "Irrelevant, promotional, or bot-like messages with no genuine inquiry",
  fees_inquiry: "Questions about fees, pricing, costs, payment options, or financial aspects",
  course_info: "Questions about specific courses, curriculum, subjects, or program details",
  admission: "Questions about admission process, eligibility, requirements, deadlines, or enrollment",
  placement: "Questions about job placement, career opportunities, internships, or industry connections",
  faculty: "Questions about teachers, professors, faculty qualifications, or teaching methods",
  facilities: "Questions about campus facilities, infrastructure, hostel, or amenities",
  schedule: "Questions about class timings, duration, batch schedules, or academic calendar",
  certification: "Questions about degrees, certificates, accreditation, or recognition",
  general: "General inquiries, greetings, or conversations that don't fit other categories"
};

export type ConversationCategory = keyof typeof CATEGORY_DEFINITIONS;

interface CategorizationResult {
  category: ConversationCategory;
  confidence: number;
  reasoning: string;
}

export async function categorizeConversation(
  conversationId: string,
  openaiApiKey?: string
): Promise<CategorizationResult | null> {
  try {
    const conversationMessages = await db
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(messages.createdAt);

    if (conversationMessages.length === 0) {
      return null;
    }

    const userMessages = conversationMessages
      .filter(m => m.role === "user")
      .map(m => m.content)
      .join("\n");

    if (!userMessages.trim()) {
      return { category: "general", confidence: 100, reasoning: "No user messages found" };
    }

    const apiKey = openaiApiKey || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    if (!apiKey) {
      console.error("[Categorization] No OpenAI API key available");
      return null;
    }

    const openai = new OpenAI({ apiKey });

    const categoryList = Object.entries(CATEGORY_DEFINITIONS)
      .map(([key, desc]) => `- ${key}: ${desc}`)
      .join("\n");

    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You are a conversation categorizer. Analyze the user messages and classify them into exactly one category.

Categories:
${categoryList}

Respond with JSON only:
{"category": "category_name", "confidence": 0-100, "reasoning": "brief explanation"}`
        },
        {
          role: "user",
          content: `Categorize this conversation based on user messages:\n\n${userMessages}`
        }
      ],
      temperature: 0.3,
      max_tokens: 150,
      response_format: { type: "json_object" }
    });

    const result = JSON.parse(response.choices[0].message.content || "{}");
    
    const category = Object.keys(CATEGORY_DEFINITIONS).includes(result.category) 
      ? result.category as ConversationCategory 
      : "general";
    
    return {
      category,
      confidence: Math.min(100, Math.max(0, result.confidence || 80)),
      reasoning: result.reasoning || "AI categorization"
    };
  } catch (error) {
    console.error("[Categorization] Error:", error);
    return null;
  }
}

export async function categorizeAndSaveConversation(
  conversationId: string,
  openaiApiKey?: string
): Promise<boolean> {
  const result = await categorizeConversation(conversationId, openaiApiKey);
  
  if (!result) return false;

  try {
    await db.update(conversations)
      .set({
        category: result.category,
        categoryConfidence: result.confidence.toString()
      })
      .where(eq(conversations.id, conversationId));
    
    return true;
  } catch (error) {
    console.error("[Categorization] Failed to save category:", error);
    return false;
  }
}

export async function batchCategorizeUncategorized(
  businessAccountId: string,
  limit: number = 50,
  openaiApiKey?: string
): Promise<{ processed: number; failed: number }> {
  const uncategorized = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.businessAccountId, businessAccountId),
        isNull(conversations.category)
      )
    )
    .orderBy(desc(conversations.createdAt))
    .limit(limit);

  let processed = 0;
  let failed = 0;

  for (const conv of uncategorized) {
    const success = await categorizeAndSaveConversation(conv.id, openaiApiKey);
    if (success) {
      processed++;
    } else {
      failed++;
    }
  }

  return { processed, failed };
}

export async function getCategoryBreakdown(
  businessAccountId: string,
  fromDate?: Date,
  toDate?: Date
): Promise<{ category: string; count: number; label: string }[]> {
  const conditions = [
    eq(conversations.businessAccountId, businessAccountId),
    sql`${conversations.category} IS NOT NULL`
  ];

  if (fromDate) {
    conditions.push(sql`${conversations.createdAt} >= ${fromDate}`);
  }

  if (toDate) {
    conditions.push(sql`${conversations.createdAt} <= ${toDate}`);
  }

  const results = await db
    .select({
      category: conversations.category,
      count: sql<number>`count(*)::int`
    })
    .from(conversations)
    .where(and(...conditions))
    .groupBy(conversations.category);

  const labels: Record<string, string> = {
    spam: "Spam",
    fees_inquiry: "Fees Inquiry",
    course_info: "Course Information",
    admission: "Admission Process",
    placement: "Placement & Career",
    faculty: "Faculty & Teaching",
    facilities: "Campus Facilities",
    schedule: "Schedule & Timing",
    certification: "Certification",
    general: "General"
  };

  return results.map(r => ({
    category: r.category || "unknown",
    count: r.count,
    label: labels[r.category || ""] || r.category || "Unknown"
  }));
}

export { CATEGORY_DEFINITIONS };
