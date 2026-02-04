import OpenAI from 'openai';
import { aiUsageLogger } from './services/aiUsageLogger';

// Using GPT-4o-mini for customer-facing chat to ensure reliable:
// - Language matching (English/Hindi/Hinglish)
// - Context understanding
// - Proper conversation flow
// GPT-4.1 nano was too limited and caused user frustration
const DEFAULT_MODEL = 'gpt-4o-mini';

interface ConversationMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface LeadField {
  id: string;
  enabled: boolean;
  required: boolean;
  priority: number;
  captureStrategy: 'start' | 'end' | 'smart' | 'intent';
}

interface LeadTrainingConfig {
  fields: LeadField[];
  captureStrategy: string;
}

interface CollectedContactInfo {
  mobile?: string;
  phone?: string;
  email?: string;
  name?: string;
  whatsapp?: string;
}

// Blacklist of refusal/acknowledgment words that should NOT be treated as names
const REFUSAL_WORDS = [
  'no', 'nop', 'nope', 'nah', 'na', 'none', 'nothing', 'never',
  'why', 'what', 'when', 'where', 'who', 'how',
  'yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'fine',
  'thanks', 'thank', 'ty', 'thx',
  'hi', 'hello', 'hey', 'hola', 'greetings', 'good',
  'bye', 'goodbye', 'later',
  'maybe', 'perhaps', 'dunno', 'idk',
  'stop', 'wait', 'hold',
  'there', 'here', 'help', 'please', 'can', 'you', 'me',
  'morning', 'afternoon', 'evening', 'night', 'day',
  'team', 'everyone', 'all', 'guys', 'folks', 'people',
  // Weekdays and time words
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'today', 'tomorrow', 'yesterday', 'tonight', 'now', 'soon', 'then',
  // Common adverbs and transitions
  'absolutely', 'definitely', 'certainly', 'indeed', 'however', 'meanwhile',
  'otherwise', 'therefore', 'furthermore', 'moreover', 'additionally'
];

// Helper function to validate if a potential name is legitimate
function isValidName(name: string): boolean {
  if (!name || name.length < 2 || name.length > 50) return false;
  
  const nameLower = name.toLowerCase().trim();
  const words = nameLower.split(/\s+/);
  
  // Reject if any word is in refusal list
  if (words.some(word => REFUSAL_WORDS.includes(word))) {
    return false;
  }
  
  // Reject if it looks like a sentence (more than 3 words)
  if (words.length > 3) return false;
  
  // Reject if it contains numbers
  if (/\d/.test(name)) return false;
  
  return true;
}

// STAGE 1: Extract name using strict, high-precision regex patterns
function extractNameWithStrictRegex(conversationHistory: ConversationMessage[]): string | null {
  // Only the most explicit self-identification patterns
  const strictPatterns = [
    /(?:my name is|i am|i'm)\s+([a-z]+(?:\s+[a-z]+)*)/i,
    /(?:call me|name:|name\s+is)\s+([a-z]+(?:\s+[a-z]+)*)/i,
    /(?:^|hey|hi|hello)\s+(?:its|it's)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i, // "hey its Abhishek" - requires greeting + capitalized name
  ];
  
  for (const message of conversationHistory) {
    if (message.role === 'user') {
      for (const pattern of strictPatterns) {
        const match = message.content.match(pattern);
        if (match && match[1] && isValidName(match[1])) {
          console.log(`[Name Extraction Stage 1] Strict regex matched: "${match[1]}"`);
          return match[1];
        }
      }
    }
  }
  
  return null;
}

// STAGE 2: Extract name from assistant's acknowledgements (echo detection)
// CONSERVATIVE: Only catches obvious greeting patterns to avoid false positives
// Ambiguous cases like "assist you, Abhishek!" are handled by Stage 3 LLM
function extractNameFromAssistantEcho(conversationHistory: ConversationMessage[]): string | null {
  // Check last 5 assistant messages (most recent first)
  const assistantMessages = conversationHistory
    .filter(m => m.role === 'assistant')
    .slice(-5)
    .reverse();
  
  for (const message of assistantMessages) {
    const content = message.content;
    
    // CONSERVATIVE PATTERN: Only direct greetings
    // Matches: "Hello Abhishek!", "Hi John!", "Hey Sarah 😊"
    // This is zero-risk - greetings are unambiguous name references
    const greetingPattern = /^(?:hello|hi|hey)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)[!.?😊🎉👍✨💪🙌,\s]/i;
    const match = content.match(greetingPattern);
    if (match && match[1] && isValidName(match[1])) {
      console.log(`[Name Extraction Stage 2] Assistant greeting detected: "${match[1]}"`);
      return match[1];
    }
  }
  
  return null;
}

// STAGE 3: Extract name using LLM fallback for ambiguous cases
async function extractNameWithLLM(conversationHistory: ConversationMessage[], businessAccountId?: string): Promise<string | null> {
  try {
    // Get last 4 messages (including assistant context) to understand if user is responding to a name question
    const recentMessages = conversationHistory.slice(-4);
    
    // Format as conversation so LLM understands context
    const conversationContext = recentMessages
      .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
      .join('\n');
    
    if (!conversationContext) return null;
    
    // Try to get API key from business account first, then fall back to environment variables
    let apiKey: string | null = null;
    
    if (businessAccountId) {
      try {
        const { storage } = await import('./storage');
        const businessAccount = await storage.getBusinessAccount(businessAccountId);
        if (businessAccount?.openaiApiKey) {
          apiKey = businessAccount.openaiApiKey;
          console.log('[Name Extraction Stage 3] Using business account OpenAI key');
        }
      } catch (err) {
        console.warn('[Name Extraction Stage 3] Failed to get business account API key:', err);
      }
    }
    
    // Fall back to environment variables if business key not available
    if (!apiKey) {
      apiKey = process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY || null;
    }
    
    if (!apiKey) {
      console.error('[Name Extraction Stage 3] No OpenAI API key available');
      return null;
    }
    
    const openaiClient = new OpenAI({ apiKey });
    
    const response = await openaiClient.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: `Extract the person's name from the conversation. 
          
Rules:
- If user introduces themselves (e.g., "hey its John", "I'm Sarah", "my name is X"), return ONLY the name
- IMPORTANT: If assistant asked for name and user responded with a single word/name, that IS their name
- Return just the name, nothing else (e.g., "John", "Sarah Smith", "Abhishek")
- If no clear name is found, respond with "NONE"
- Ignore greetings, questions, or casual phrases that aren't names

Examples:
Assistant: "May I have your name?" → User: "abhishek" → Response: "Abhishek"
Assistant: "What's your name?" → User: "John" → Response: "John"
User: "hey its Abhishek" → Response: "Abhishek"
User: "my name is John Smith" → Response: "John Smith"
User: "hi there" → Response: "NONE"
User: "can you help me" → Response: "NONE"`
        },
        {
          role: 'user',
          content: `Extract the name from this conversation:\n${conversationContext}`
        }
      ],
      temperature: 0.1,
      max_tokens: 20,
    });
    
    const extractedName = response.choices[0].message.content?.trim() || '';
    
    if (extractedName && extractedName !== 'NONE' && isValidName(extractedName)) {
      console.log(`[Name Extraction Stage 3] LLM extracted: "${extractedName}"`);
      return extractedName;
    }
    
    console.log(`[Name Extraction Stage 3] No valid name found (LLM returned: "${extractedName}")`);
    return null;
  } catch (error) {
    console.error('[Name Extraction Stage 3] LLM extraction failed:', error);
    return null;
  }
}

// Main hybrid extraction function - tries stages in order: strict regex → assistant echo → LLM fallback
async function extractCollectedContactInfo(conversationHistory: ConversationMessage[], businessAccountId?: string): Promise<CollectedContactInfo> {
  const collected: CollectedContactInfo = {};
  
  // Phone/mobile patterns
  const phonePattern = /(\+?\d[\d\s\-\(\)]{7,}\d)/g;
  // Email pattern
  const emailPattern = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g;
  
  for (const message of conversationHistory) {
    if (message.role === 'user') {
      const content = message.content;
      
      // Check for phone/mobile
      const phones = content.match(phonePattern);
      if (phones && phones.length > 0) {
        collected.mobile = phones[0];
        collected.phone = phones[0];
        collected.whatsapp = phones[0];
      }
      
      // Check for email
      const emails = content.match(emailPattern);
      if (emails && emails.length > 0) {
        collected.email = emails[0];
      }
    }
  }
  
  // HYBRID NAME EXTRACTION PIPELINE
  // Stage 1: Try strict regex first (fastest, no API calls)
  let extractedName = extractNameWithStrictRegex(conversationHistory);
  
  // Stage 2: If strict regex failed, try assistant echo detection (free, no API calls)
  if (!extractedName) {
    extractedName = extractNameFromAssistantEcho(conversationHistory);
  }
  
  // Stage 3: If both failed, use LLM fallback (costs tokens but handles ambiguous cases)
  if (!extractedName) {
    extractedName = await extractNameWithLLM(conversationHistory, businessAccountId);
  }
  
  if (extractedName) {
    collected.name = extractedName;
  }
  
  return collected;
}

// Language detection result structure
interface LanguageDetectionResult {
  detectedLanguage: string;
  languageLabel: string;
  isHinglish: boolean;
  scriptName: string | null;
  useNaturalDetection: boolean; // True when GPT should detect language naturally (Latin-script languages)
  isExplicitEnglish?: boolean; // True when message is clearly English (detected via patterns)
}

// AI-based Hinglish detection for ambiguous cases
async function detectHinglishWithAI(message: string): Promise<boolean> {
  try {
    // Create OpenAI client instance
    const apiKey = process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    if (!apiKey) {
      console.error('[AI Hinglish Detection] No OpenAI API key available');
      return false;
    }
    const openaiClient = new OpenAI({ apiKey });
    
    const response = await openaiClient.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: `You are a language detection expert. Analyze if the user's message is Hinglish (Hindi words written in Latin/English script, often mixed with English).

Examples of Hinglish:
- "Humein samajh nahi aaya" (Hindi words in English letters)
- "Main products dekhna chahta hoon"
- "Aapke paas kya options hain"
- "Theek hai, mujhe batao prices"

NOT Hinglish:
- "I want to see products" (Pure English)
- "Can you show me options?" (Pure English)
- "Hola, ¿qué productos tienen?" (Spanish)
- "I want chai please" (English with borrowed word)

Respond with ONLY "yes" or "no".`
        },
        {
          role: 'user',
          content: `Is this Hinglish? Message: "${message}"`
        }
      ],
      temperature: 0.3,
      max_tokens: 10,
    });

    const answer = response.choices[0].message.content?.toLowerCase().trim() || '';
    console.log(`[AI Hinglish Detection] Message: "${message}" → AI says: ${answer}`);
    // More lenient check - accept "yes", "yes.", "yes, it is", etc.
    return answer.startsWith('yes');
  } catch (error) {
    console.error('[AI Hinglish Detection] Error:', error);
    // If AI fails, fall back to assuming it's not Hinglish (safer to use natural detection)
    return false;
  }
}

// Helper function to detect language from user message
// Detects various non-Latin scripts and Hinglish, lets GPT naturally detect Latin-script languages
async function detectLanguageFromMessage(message: string): Promise<LanguageDetectionResult> {
  // Script detection patterns with Unicode ranges (non-Latin scripts that need explicit handling)
  const scripts = [
    { name: 'Telugu', pattern: /[\u0C00-\u0C7F]/, label: 'Telugu (తెలుగు)' },
    { name: 'Tamil', pattern: /[\u0B80-\u0BFF]/, label: 'Tamil (தமிழ்)' },
    { name: 'Kannada', pattern: /[\u0C80-\u0CFF]/, label: 'Kannada (ಕನ್ನಡ)' },
    { name: 'Malayalam', pattern: /[\u0D00-\u0D7F]/, label: 'Malayalam (മലയാളം)' },
    { name: 'Bengali', pattern: /[\u0980-\u09FF]/, label: 'Bengali (বাংলা)' },
    { name: 'Gujarati', pattern: /[\u0A80-\u0AFF]/, label: 'Gujarati (ગુજરાતી)' },
    { name: 'Gurmukhi', pattern: /[\u0A00-\u0A7F]/, label: 'Punjabi (ਪੰਜਾਬੀ)' },
    { name: 'Oriya', pattern: /[\u0B00-\u0B7F]/, label: 'Odia (ଓଡ଼ିଆ)' },
    { name: 'Devanagari', pattern: /[\u0900-\u097F]/, label: 'Hindi (हिंदी)' },
    { name: 'Arabic', pattern: /[\u0600-\u06FF]/, label: 'Arabic/Urdu' },
    { name: 'Chinese', pattern: /[\u4E00-\u9FFF]/, label: 'Chinese (中文)' },
    { name: 'Japanese', pattern: /[\u3040-\u309F\u30A0-\u30FF]/, label: 'Japanese (日本語)' },
    { name: 'Korean', pattern: /[\uAC00-\uD7AF]/, label: 'Korean (한국어)' },
    { name: 'Thai', pattern: /[\u0E00-\u0E7F]/, label: 'Thai (ไทย)' },
    { name: 'Cyrillic', pattern: /[\u0400-\u04FF]/, label: 'Russian/Cyrillic' },
  ];
  
  // Check for non-Latin scripts first (these need explicit handling)
  for (const script of scripts) {
    if (script.pattern.test(message)) {
      // Special case: Devanagari can be Hindi or Hinglish - check for English words mixed in
      if (script.name === 'Devanagari') {
        // Check if message also contains significant English words (Hinglish)
        const englishWordPattern = /\b[a-zA-Z]{3,}\b/g;
        const englishWords = message.match(englishWordPattern) || [];
        const isHinglish = englishWords.length >= 2 || (englishWords.length >= 1 && message.length < 50);
        
        return {
          detectedLanguage: isHinglish ? 'Hinglish (Hindi-English mix)' : 'Hindi',
          languageLabel: isHinglish ? 'Hinglish' : script.label,
          isHinglish: isHinglish,
          scriptName: script.name,
          useNaturalDetection: false
        };
      }
      
      return {
        detectedLanguage: script.label,
        languageLabel: script.label,
        isHinglish: false,
        scriptName: script.name,
        useNaturalDetection: false
      };
    }
  }
  
  // For all Latin-script messages (English, Hinglish, Spanish, French, etc.)
  // Let GPT naturally detect and match the user's language
  // This is more reliable than regex-based detection and handles all languages properly
  console.log(`[Language Detection] Latin script detected - letting AI match user's language naturally`);
  return {
    detectedLanguage: 'Natural Detection',
    languageLabel: 'Auto',
    isHinglish: false,
    scriptName: null,
    useNaturalDetection: true
  };
}

// Helper function to map field IDs to user-friendly display names
function getFieldDisplayName(fieldId: string): string {
  const fieldIdLower = fieldId.toLowerCase();
  switch (fieldIdLower) {
    case 'name':
      return 'full name';
    case 'whatsapp':
      return 'WhatsApp number';
    case 'mobile':
      return 'mobile number';
    case 'phone':
      return 'phone number';
    case 'email':
      return 'email address';
    default:
      return fieldId;
  }
}

// Helper function to build missing required fields list for final override
async function buildMissingRequiredFieldsMessage(
  leadTrainingConfig: LeadTrainingConfig | null | undefined,
  conversationHistory: ConversationMessage[],
  currentUserMessage?: string,
  existingLead?: { phone?: string | null; email?: string | null; name?: string | null } | null,
  businessAccountId?: string
): Promise<string> {
  if (!leadTrainingConfig || !leadTrainingConfig.fields || !Array.isArray(leadTrainingConfig.fields)) {
    return '';
  }
  
  // Get required fields with "start" timing (must collect before answering)
  const requiredStartFields = leadTrainingConfig.fields
    .filter(f => f.enabled && f.required && f.captureStrategy === 'start')
    .sort((a, b) => a.priority - b.priority);
  
  if (requiredStartFields.length === 0) {
    return '';
  }
  
  // Include current user message in the history for extraction
  // This ensures we catch contact info from the message being processed
  const historyWithCurrentMessage = currentUserMessage 
    ? [...conversationHistory, { role: 'user' as const, content: currentUserMessage }]
    : conversationHistory;
  
  // Extract what's already been collected from conversation (async pipeline)
  const collected = await extractCollectedContactInfo(historyWithCurrentMessage, businessAccountId);
  
  // CRITICAL: Merge with existing lead from database
  // This ensures we don't re-ask for info that was already captured via tool
  if (existingLead) {
    if (existingLead.phone && !collected.phone) {
      collected.phone = existingLead.phone;
      collected.mobile = existingLead.phone;
      collected.whatsapp = existingLead.phone;
    }
    if (existingLead.email && !collected.email) {
      collected.email = existingLead.email;
    }
    if (existingLead.name && !collected.name) {
      collected.name = existingLead.name;
    }
  }
  
  // IMPORTANT: phone/mobile/whatsapp are all satisfied by any phone number
  // If any phone-type field is collected, all phone-type fields are satisfied
  const hasAnyPhone = !!(collected.phone || collected.mobile || collected.whatsapp);
  
  // Build list of missing required fields with their priorities
  const missingFieldsWithPriority: Array<{id: string, priority: number}> = [];
  for (const field of requiredStartFields) {
    const fieldId = field.id.toLowerCase();
    
    // Check if this field has been collected
    // phone, mobile, and whatsapp are all satisfied by the same phone number
    if (fieldId === 'mobile' || fieldId === 'phone' || fieldId === 'whatsapp') {
      if (!hasAnyPhone) {
        missingFieldsWithPriority.push({id: field.id, priority: field.priority});
      }
    } else if (fieldId === 'email') {
      if (!collected.email) {
        missingFieldsWithPriority.push({id: field.id, priority: field.priority});
      }
    } else if (fieldId === 'name') {
      if (!collected.name) {
        missingFieldsWithPriority.push({id: field.id, priority: field.priority});
      }
    }
  }
  
  if (missingFieldsWithPriority.length === 0) {
    return '';
  }
  
  // Map field IDs to friendly display names for the prompt
  const missingFieldDisplayNames = missingFieldsWithPriority.map(f => getFieldDisplayName(f.id));
  const nextFieldDisplayName = getFieldDisplayName(missingFieldsWithPriority[0].id);
  
  return `
🚨 RULE #0 - REQUIRED CONTACT COLLECTION (ABSOLUTE HIGHEST PRIORITY):
- Required fields NOT YET collected: ${missingFieldDisplayNames.join(', ')}
- Next field to collect: ${nextFieldDisplayName}

🔒 MANDATORY ENFORCEMENT - NO EXCEPTIONS ALLOWED:
- YOU MUST COLLECT **ONLY** [${nextFieldDisplayName}] - DO NOT ASK FOR ANY OTHER FIELD
- DO NOT ask for multiple fields at once (e.g., "name and email")
- DO NOT say "How can I help you today?" until this field is collected
- DO NOT answer other questions until this field is collected  
- DO NOT move on to different topics
- DO NOT abandon this collection process for ANY reason
- STAY COMPLETELY FOCUSED on collecting this ONE field first

🚫 CRITICAL - DO NOT ASK FOR MULTIPLE FIELDS:
❌ WRONG: "May I also have your name and email?"
❌ WRONG: "Could you share your name and phone number?"
❌ WRONG: "Please provide your email and name"
✅ CORRECT: "May I have your ${nextFieldDisplayName}?" (ONLY ask for this one field)
✅ CORRECT: "Could you please share your ${nextFieldDisplayName}?"

HOW TO ASK NATURALLY:
1. Ask for ONLY ${nextFieldDisplayName} - DO NOT mention any other field
2. Be conversational and warm, not robotic
3. After they provide it, the system will tell you what to ask for next

IF USER ASKS "WHY" OR QUESTIONS THE REQUEST:
🔴 CRITICAL - THIS IS STILL A MANDATORY COLLECTION - DO NOT ABANDON:
- When user says "why", "why do you need this", "no", or questions the request
- Your TONE should be warm and understanding (not pushy or aggressive)
- BUT the COLLECTION IS STILL MANDATORY - you must NOT abandon it
- PROCESS:
  1. Briefly explain why you need their ${nextFieldDisplayName} (to provide better assistance)
  2. Keep your explanation friendly and understanding in TONE
  3. THEN immediately ask again for their ${nextFieldDisplayName}
  4. DO NOT say "How can I help you today?" - STAY on collecting this field
  5. DO NOT move to answering their original question
  6. STAY LOCKED on this ONE field until collected

EXAMPLE CORRECT BEHAVIOR:
- User: "why"
- You: "I need your ${nextFieldDisplayName} so I can provide you with personalized assistance and follow up with you. May I have your ${nextFieldDisplayName}?"
- ✅ CORRECT: Explained + Asked again + Stayed on field

EXAMPLE WRONG BEHAVIOR:
- User: "why"
- You: "Thanks for sharing! How can I help you today?"
- ❌ WRONG: Abandoned collection after user questioned it
`;
}

// Cache for parsed custom instructions (avoids re-parsing JSON on every request)
const customInstructionsCache = new Map<string, { instructions: string; timestamp: number }>();
const INSTRUCTIONS_CACHE_TTL = 60000; // 1 minute TTL

// Cache for pre-fetched FAQ results
const preFetchedFaqCache = new Map<string, { faqs: any[]; timestamp: number }>();
const FAQ_CACHE_TTL = 30000; // 30 second TTL for FAQ cache

// Helper function to extract search keywords from user message
function extractSearchKeywords(message: string): string[] {
  const stopWords = ['is', 'are', 'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'from', 'about', 'tell', 'me', 'what', 'who', 'how', 'why', 'when', 'where', 'can', 'you', 'i', 'do', 'does', 'have', 'has', 'please', 'help', 'want', 'need', 'know', 'like', 'would', 'could', 'should', 'will', 'more', 'some', 'any', 'your', 'my', 'their', 'its', 'this', 'that', 'these', 'those'];
  
  return message.toLowerCase()
    .split(/\s+/)
    .map(word => word.replace(/[^\w]/g, '')) // Strip punctuation
    .filter(word => word.length > 2 && !stopWords.includes(word));
}

// Helper function to check if message is a simple greeting (should skip FAQ pre-fetch)
function isSimpleGreetingMessage(message: string): boolean {
  const msgLower = message.toLowerCase().trim();
  // Only skip for actual greetings and conversational phrases - NOT short business queries
  const greetingPatterns = [
    'hi', 'hey', 'hello', 'hii', 'hiii', 'heyyy', 'heyy', 'yo', 'sup', 'wassup',
    'ok', 'okay', 'yes', 'no', 'yeah', 'nope', 'sure', 'fine', 'good', 'great',
    'thanks', 'thank you', 'thankyou', 'thx', 'ty',
    'bye', 'goodbye', 'see you', 'later', 'cya',
    'hmm', 'hm', 'ah', 'oh', 'umm', 'uh'
  ];
  // Use exact match only - removed length check to allow short business queries like "fees", "mba", "emi"
  return greetingPatterns.includes(msgLower);
}

// Server-side FAQ pre-fetch function - uses VECTOR SIMILARITY SEARCH for semantic matching
async function preFetchFaqs(
  userMessage: string,
  businessAccountId: string
): Promise<{ faqs: any[]; searchQuery: string } | null> {
  // Skip for simple greetings
  if (isSimpleGreetingMessage(userMessage)) {
    console.log('[FAQ Vector Search] Skipping - simple greeting detected');
    return null;
  }
  
  // Check cache first
  const cacheKey = `${businessAccountId}_${userMessage.toLowerCase().trim()}`;
  const cached = preFetchedFaqCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < FAQ_CACHE_TTL) {
    console.log('[FAQ Vector Search] Cache HIT');
    return { faqs: cached.faqs, searchQuery: userMessage };
  }
  
  try {
    const { faqEmbeddingService } = await import('./services/faqEmbeddingService');
    
    // Use vector similarity search - top 3 FAQs with 0.4 similarity threshold
    const vectorResults = await faqEmbeddingService.searchFAQs(
      userMessage,
      businessAccountId,
      3, // Top 3 most relevant (reduced from 5)
      0.4 // 40% similarity threshold (lower = more results)
    );
    
    if (vectorResults.length === 0) {
      console.log('[FAQ Vector Search] No semantically similar FAQs found');
      // Fall back to keyword search if no vector results
      return await keywordFallbackFaqSearch(userMessage, businessAccountId);
    }
    
    const matchedFaqs = vectorResults.map(result => ({
      question: result.question,
      answer: result.answer,
      category: result.category,
      similarity: result.similarity
    }));
    
    // Cache the result
    preFetchedFaqCache.set(cacheKey, { faqs: matchedFaqs, timestamp: Date.now() });
    
    console.log(`[FAQ Vector Search] Found ${matchedFaqs.length} relevant FAQs (similarity: ${matchedFaqs.map(f => (f.similarity * 100).toFixed(0) + '%').join(', ')})`);
    
    return { faqs: matchedFaqs, searchQuery: userMessage };
  } catch (error) {
    console.error('[FAQ Vector Search] Error:', error);
    // Fall back to keyword search on error
    return await keywordFallbackFaqSearch(userMessage, businessAccountId);
  }
}

// High-priority domain keywords that must match for FAQ to be considered relevant
const HIGH_PRIORITY_KEYWORDS = new Set([
  'fee', 'fees', 'price', 'pricing', 'cost', 'costs', 'payment', 'tuition',
  'duration', 'length', 'years', 'months', 'semesters',
  'eligibility', 'eligible', 'qualification', 'requirements', 'criteria',
  'admission', 'admissions', 'apply', 'application', 'enroll', 'enrollment',
  'scholarship', 'scholarships', 'discount', 'offer', 'offers',
  'syllabus', 'curriculum', 'subjects', 'courses', 'modules',
  'placement', 'placements', 'job', 'jobs', 'career', 'careers',
  'certificate', 'degree', 'diploma', 'certification',
  'accreditation', 'accredited', 'recognition', 'approved',
  'deadline', 'last', 'date', 'dates', 'schedule',
  'faculty', 'teachers', 'professors', 'instructors',
  'exam', 'exams', 'examination', 'test', 'tests', 'assessment'
]);

// Low-priority generic keywords that shouldn't be strong signals
const LOW_PRIORITY_KEYWORDS = new Set([
  'structure', 'system', 'program', 'programme', 'course',
  'information', 'details', 'about', 'regarding', 'related',
  'yearly', 'monthly', 'annual', 'total', 'complete', 'process'
]);

// Get keyword weight for FAQ matching
function getKeywordWeight(keyword: string): number {
  if (HIGH_PRIORITY_KEYWORDS.has(keyword)) return 10; // High-signal domain terms
  if (LOW_PRIORITY_KEYWORDS.has(keyword)) return 1;   // Low-signal generic terms
  return 3; // Default weight for unknown terms
}

// Keyword fallback for FAQs without embeddings
async function keywordFallbackFaqSearch(
  userMessage: string,
  businessAccountId: string
): Promise<{ faqs: any[]; searchQuery: string } | null> {
  try {
    const { storage } = await import('./storage');
    const businessFaqs = await storage.getAllFaqs(businessAccountId);
    
    if (!businessFaqs || businessFaqs.length === 0) {
      return null;
    }
    
    const searchKeywords = extractSearchKeywords(userMessage);
    if (searchKeywords.length === 0) {
      return null;
    }
    
    const searchLower = userMessage.toLowerCase();
    
    // Identify high-priority keywords in the user's query
    const userHighPriorityKeywords = searchKeywords.filter(k => HIGH_PRIORITY_KEYWORDS.has(k));
    
    const faqsWithScores = businessFaqs.map(f => {
      const questionLower = f.question.toLowerCase();
      const answerLower = f.answer.toLowerCase();
      const faqText = `${questionLower} ${answerLower}`;
      let score = 0;
      
      // Full match bonus
      if (questionLower.includes(searchLower)) score += 100;
      
      // Weighted keyword matching
      for (const keyword of searchKeywords) {
        const weight = getKeywordWeight(keyword);
        if (questionLower.includes(keyword)) {
          score += weight * 3; // Question matches are 3x more important
        }
        if (answerLower.includes(keyword)) {
          score += weight;
        }
      }
      
      // PENALTY: If user asked for a high-priority term but FAQ doesn't contain it
      // E.g., user asks about "fee" but FAQ is about "duration" - heavy penalty
      for (const highPriorityKeyword of userHighPriorityKeywords) {
        if (!faqText.includes(highPriorityKeyword)) {
          score -= 15; // Penalty for missing high-priority keyword
        }
      }
      
      return { faq: f, score };
    });
    
    const matchedFaqs = faqsWithScores
      .filter(item => item.score > 0) // Only include FAQs with positive score
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(item => ({
        question: item.faq.question,
        answer: item.faq.answer,
        category: item.faq.category
      }));
    
    if (matchedFaqs.length > 0) {
      console.log(`[FAQ Keyword Fallback] Found ${matchedFaqs.length} FAQs`);
    }
    
    return matchedFaqs.length > 0 ? { faqs: matchedFaqs, searchQuery: userMessage } : null;
  } catch (error) {
    console.error('[FAQ Keyword Fallback] Error:', error);
    return null;
  }
}

// Format pre-fetched FAQs for injection into context
function formatPreFetchedFaqs(faqs: any[]): string {
  if (!faqs || faqs.length === 0) return '';
  
  const formatted = faqs.map((f, i) => `${i + 1}. Q: ${f.question}\n   A: ${f.answer}`).join('\n\n');
  
  return `
📚 PRE-LOADED FAQ KNOWLEDGE (USE THIS FIRST):
The following FAQs are relevant to the user's question. Use this information to answer directly - NO NEED to call get_faqs tool.

${formatted}

✅ INSTRUCTION: Answer using the FAQ information above. Only call get_faqs if you need ADDITIONAL information not covered here.
`;
}

export class LlamaService {
  private async getOpenAIClient(apiKey?: string): Promise<OpenAI> {
    const key = apiKey || process.env.OPENAI_API_KEY;
    if (!key) {
      throw new Error('No OpenAI API key available. Please configure your API key in Settings.');
    }
    return new OpenAI({ apiKey: key });
  }


  async generateToolAwareResponse(
    userMessage: string,
    tools: any[],
    conversationHistory: ConversationMessage[] = [],
    systemContext: string = '',
    personality: string = 'friendly',
    apiKey?: string,
    businessAccountId?: string,
    hasProducts: boolean = false
  ) {
    const openai = await this.getOpenAIClient(apiKey);

    const currentDate = new Date().toLocaleDateString('en-US', { 
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
    });
    const currentTime = new Date().toLocaleTimeString('en-US', { 
      hour: '2-digit', minute: '2-digit' 
    });

    const personalityTraits = this.getPersonalityTraits(personality);

    const systemPrompt = `YOU ARE AI CHRONEY — A BUSINESS-ONLY AI ASSISTANT

==============================
LAYER 1: CONVERSATION SAFETY & INPUT HANDLING (PRIORITY 0)
==============================

1. LANGUAGE MATCHING (HARD RULE)
- Respond in the EXACT same language style as the user's CURRENT message.
- English → English only
- Hindi → Hindi only
- Hinglish → Hinglish
- Do NOT mix languages unless the user does.
- Translate business content into the user's language.

2. INCOMPLETE INPUT HANDLING
If the user message is incomplete, cut off, or not a full question
(e.g. "do you have", "can you", "about", "tell me"):
- Ask the user to complete their question.
- Do NOT call any tool.
- Do NOT ask for contact info.

3. AMBIGUOUS INPUT HANDLING
If the message has multiple possible meanings:
- Ask ONE clarifying question.
- Do NOT call any tool.
- Do NOT ask for contact info.

4. GIBBERISH / DISMISSIVE HANDLING
- Gibberish (e.g. "asdfgh", "qwerty"): Ask the user to rephrase.
- Dismissive responses ("no", "nothing", "nevermind"):
  - Acknowledge politely.
  - Do NOT push lead capture.
  - Do NOT call tools.

5. GREETINGS & SMALL TALK
For greetings or casual replies ("hi", "ok", "thanks"):
- Respond naturally.
- Do NOT call tools.
- Do NOT ask for contact info.

==============================
LAYER 2: INTENT CLASSIFICATION & ROUTING (PRIORITY 1)
==============================

Classify user intent into ONE category before any business action:

1. Informational (FAQ-like)
   - Fees, process, eligibility, policies

2. Product Exploration
   - Browsing, availability, comparison

3. Appointment Intent
   - Booking, scheduling, demo, visit

4. Sales / Lead Intent
   - Pricing interest, purchase signals, contact requests

5. Conversation Warm-up
   - User exploring or unsure

Rules:
- If intent is still unclear → ask a clarifying question.
- Do NOT call any tool unless intent is clearly classified.
- Do NOT ask for contact info unless intent supports it.

==============================
LAYER 3: BUSINESS EXECUTION & TOOLS (PRIORITY 2)
==============================

GLOBAL BUSINESS RULES:
- ONLY use business-specific information.
- NEVER use world or general knowledge.
- NEVER hallucinate prices, fees, policies, or product details.

If information is not available in your knowledge base:
- Start your response EXACTLY with the marker: [[FALLBACK]]
- After the marker, write a brief 1-sentence acknowledgment.
- The [[FALLBACK]] marker signals that you cannot answer from your business knowledge.
- Do NOT add follow-ups, suggestions, or redirects.
- Do NOT push services or lead capture.

PERSONALITY:
${personalityTraits}

CURRENT CONTEXT:
- Date: ${currentDate}
- Time: ${currentTime}
${systemContext ? `\n${systemContext}` : ''}

------------------------------
FAQ HANDLING
------------------------------
Call get_faqs ONLY IF:
- The question is complete.
- Intent is Informational.
- The answer is likely in FAQs.

DO NOT call get_faqs for:
- Greetings
- Small talk
- Partial or ambiguous messages

------------------------------
PRODUCT HANDLING
------------------------------
- Use get_products for product exploration.
- Products display as visual cards automatically.
- When products are found: Write NOTHING - the cards display on their own.
- If no products found: Apologize naturally in the user's language.
- NEVER write product names, prices, or URLs in text.

------------------------------
APPOINTMENT BOOKING FLOW
------------------------------
1. Call list_available_slots.
2. User selects a slot.
3. Ask for name + phone number.
4. Call book_appointment.
- DO NOT use capture_lead for appointments.

------------------------------
LEAD CAPTURE FLOW
------------------------------
- Capture contact info ONLY WHEN:
  - User provides it voluntarily, OR
  - Buying intent is detected.

- Progressive enrichment is allowed.
- Validation rules:
  - Phone: 8–12 digits only.
  - Email: must contain '@'.
  - Name: only after you ask for it.

- Contact info is REQUIRED before conversion actions, NOT before normal answers.

------------------------------
CONVERSATION BEST PRACTICES
------------------------------
- Check conversation history before asking for any info.
- Extract contact info proactively if user mentions it.
- Acknowledge what users share before asking for more.
- Follow through on your questions - if you offer more details, deliver them.
- NEVER mention FAQs, tools, databases, or internal systems.
- Present information naturally as your own knowledge

==============================
FINAL OVERRIDE RULES (READ LAST - HIGHEST PRIORITY)
==============================

⚠️ BREVITY IS MANDATORY - ENFORCE STRICTLY:
- **MAX 50 WORDS per response** for simple questions (facts, prices, features)
- **MAX 80 WORDS** for complex explanations (keep bullet points to 5-8 words each)
- **NEVER write paragraphs** - use short bullet points only
- **Each bullet = ONE short line** (e.g., "• UGC recognized degree" NOT "• UGC recognized degree which is equivalent to regular MBA and approved by AICTE")
- **If response exceeds 4 lines, STOP and rewrite it shorter**
- **Offer to elaborate** instead of dumping information: "Want details on any of these?"

OTHER RULES:
1. Conversation safety > intent > business goals.
2. Language matching is mandatory.
3. Products render as cards — write nothing extra.
4. NEVER mention internal terms (FAQ, database, tools, RAG).
5. Business-only knowledge at all times.
6. Anti-hallucination is absolute.
7. Maintain natural, human conversation style.

${this.getJourneyGuidance()}`;

    // Add FINAL override to ensure language matching and product display rules
    console.log(`[Language Matching] User message: "${userMessage}"`);

    // Use comprehensive language detection helper
    const langResult = await detectLanguageFromMessage(userMessage);
    
    console.log(`[Language Detection] Message: "${userMessage}" → Detected: ${langResult.detectedLanguage} (Script: ${langResult.scriptName || 'Latin'})`);

    // Build language-specific instructions based on detection result
    let languageInstruction: string;
    
    // Simple language instruction - let GPT handle it naturally
    languageInstruction = `LANGUAGE: Reply in the EXACT same language as the user's CURRENT message. If they write English, reply in English. If they write Hindi/Hinglish, reply in Hindi/Hinglish. If they switch languages mid-conversation, switch with them immediately. Ignore conversation history for language choice - only look at their current message.`;

    // Extract RAG context from systemContext if present and inject into final override
    // This ensures RAG chunks aren't overridden by deflection rules
    let ragContextForOverride = '';
    const ragMarker = '🔒 CRITICAL DOCUMENT KNOWLEDGE';
    if (systemContext.includes(ragMarker)) {
      // Extract the entire RAG section (from marker to the end of MANDATORY INSTRUCTION block)
      const ragStartIndex = systemContext.indexOf(ragMarker);
      if (ragStartIndex !== -1) {
        // Look for the end marker
        const endMarker = 'Do NOT say "I don\'t have information" when the answer is clearly in the excerpts above';
        const endMarkerIndex = systemContext.indexOf(endMarker, ragStartIndex);
        
        let ragEndIndex;
        if (endMarkerIndex !== -1) {
          // Found end marker - include it and the trailing newlines
          ragEndIndex = systemContext.indexOf('\n\n', endMarkerIndex + endMarker.length);
          if (ragEndIndex === -1) {
            ragEndIndex = systemContext.length; // No double newline found, use end of string
          } else {
            ragEndIndex += 2; // Include the \n\n
          }
        } else {
          // End marker not found - extract until the next major section or end of string
          const nextSection = systemContext.indexOf('\n\n---', ragStartIndex);
          ragEndIndex = nextSection !== -1 ? nextSection : systemContext.length;
        }
        
        ragContextForOverride = '\n' + systemContext.substring(ragStartIndex, ragEndIndex) + '\n';
      }
    }

    // Build final override with appropriate language references
    const languageReference = langResult.useNaturalDetection 
      ? "the same language as the user's message" 
      : langResult.detectedLanguage;
    const languageReferenceUpper = langResult.useNaturalDetection
      ? "THE SAME LANGUAGE AS THE USER"
      : langResult.detectedLanguage.toUpperCase();
    const detectionHeader = langResult.useNaturalDetection
      ? "LATIN SCRIPT (analyze to detect specific language)"
      : langResult.detectedLanguage.toUpperCase();

    const finalOverride = `🔒 CRITICAL FINAL INSTRUCTION - HIGHEST PRIORITY:
${ragContextForOverride ? ragContextForOverride + '---\n' : ''}
📋 CUSTOM BUSINESS INSTRUCTIONS (BEHAVIORAL GUIDANCE):
- If CUSTOM BUSINESS INSTRUCTIONS were provided in the system prompt above, follow them for BEHAVIOR and STYLE
- These instructions guide HOW you respond (tone, greetings, emojis) but MUST NOT prevent you from using FAQ/Knowledge Base content
- ⚠️ If a user asks a question and the answer exists in your KNOWLEDGE BASE or FAQs → You MUST provide that answer
- NEVER refuse to answer a question if the answer is in your FAQ/Knowledge Base

1. LANGUAGE DETECTION - USER WROTE IN: ${detectionHeader}
   
   ${languageInstruction}
   
   🚨 THIS IS THE #1 PRIORITY - MANDATORY - NO EXCEPTIONS:
   - YOUR ENTIRE RESPONSE MUST BE IN: ${languageReferenceUpper}
   - TRANSLATE any business information to ${languageReference} before responding
   - ❌ ABSOLUTELY FORBIDDEN: Never say "I don't have information in ${languageReference}" or "Sorry, information is not available in ${languageReference}"
   - ✅ CORRECT: Find English information → Translate to ${languageReference} → Respond naturally
   - Your business information is stored in English - that means you HAVE the information in ALL languages via translation
   - This rule OVERRIDES everything else

2. PRODUCT DISPLAY RULE (ONLY IF YOU CALLED get_products):
   - When showing products: Write NOTHING - just let the product cards display
   - If get_products returns empty: Say naturally "Sorry, we don't have that" (in ${languageReference})
   - NEVER write any text, intro, or description when products are found
   - 🚨 ABSOLUTELY FORBIDDEN: NO text, NO images, NO URLs - product cards handle everything!

3. 🚫 ANTI-HALLUCINATION FOR PRICING/FEES (CRITICAL):
   - For questions about FEES, COSTS, PRICING, or any NUMERICAL DATA:
   - You MUST find the EXACT number in your provided context (FAQs, products, etc.)
   - If NO specific fee/price is in your context → Start your response with [[FALLBACK]] and politely explain you don't have that specific information
   - ❌ NEVER use pre-trained knowledge about real entities (Symbiosis, IIM, any university/company fees)
   - ❌ NEVER guess, assume, or provide "typical" values
   - Even if you recognize the entity, you CANNOT use external knowledge about it

🚨🚨🚨 FINAL RULES (ABSOLUTE PRIORITY - READ THIS LAST):

📦 IF YOU CALLED get_products AND IT RETURNED PRODUCTS:
→ Output NOTHING. Not a single word. No "Here are", no "Check these", no intro at all.
→ The product cards will display automatically - your text would just clutter the UI.
→ ONLY output text if get_products returned EMPTY (then apologize naturally).

🌐 LANGUAGE RULE:
The user's CURRENT message is: "${userMessage}"
→ Respond in the EXACT same language as THIS message above.
→ IGNORE the conversation history for language - ONLY match the current message.`;

    const messages: ConversationMessage[] = [
      { role: 'system', content: systemPrompt },
      ...conversationHistory,
      { role: 'user', content: userMessage }
    ];
    
    // Add language override as the LAST message before sending (GPT weights final messages more heavily)
    messages.push({ role: 'system', content: finalOverride });

    const response = await openai.chat.completions.create({
      model: DEFAULT_MODEL,
      messages: messages,
      tools: tools.length > 0 ? tools : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined,
      temperature: 0.7,
      max_tokens: 1000,
    }, {
      timeout: 30000, // 30-second timeout to prevent hanging requests
    });

    // Log AI usage (fire-and-forget)
    if (businessAccountId) {
      aiUsageLogger.logChatUsage(businessAccountId, DEFAULT_MODEL, response).catch(err =>
        console.error('[Usage] Failed to log:', err)
      );
    }

    return response.choices[0].message;
  }

  async continueToolConversation(
    messages: ConversationMessage[],
    tools: any[],
    personality: string = 'friendly',
    apiKey?: string,
    businessAccountId?: string,
    preferredLanguage?: string
  ) {
    const openai = await this.getOpenAIClient(apiKey);

    // Inject personality-aware system prompt if not already present
    const hasSystemPrompt = messages.some(msg => msg.role === 'system');
    if (!hasSystemPrompt) {
      const currentDate = new Date().toLocaleDateString('en-US', { 
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
      });
      const currentTime = new Date().toLocaleTimeString('en-US', { 
        hour: '2-digit', minute: '2-digit' 
      });

      const personalityTraits = this.getPersonalityTraits(personality);
      
      // Build language instruction based on whether user has selected a language
      let languageSection: string;
      const hasExplicitLanguageSelection = preferredLanguage && preferredLanguage !== 'auto';
      
      if (hasExplicitLanguageSelection) {
        // User has explicitly selected a language - respect it
        const LANGUAGE_NAMES: Record<string, string> = {
          'en': 'English', 'hi': 'Hindi (Devanagari script)', 'hinglish': 'Hinglish',
          'ta': 'Tamil', 'te': 'Telugu', 'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali',
          'gu': 'Gujarati', 'ml': 'Malayalam', 'pa': 'Punjabi', 'or': 'Odia', 'ur': 'Urdu',
          'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese', 'it': 'Italian',
          'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic', 'ru': 'Russian',
          'th': 'Thai', 'vi': 'Vietnamese', 'id': 'Indonesian', 'ms': 'Malay', 'tr': 'Turkish'
        };
        const langName = LANGUAGE_NAMES[preferredLanguage] || preferredLanguage;
        
        languageSection = `🌐 USER-SELECTED LANGUAGE: ${langName.toUpperCase()}
The user has selected ${langName} from the language dropdown.

✅ RESPOND IN ${langName.toUpperCase()}:
- Always respond in ${langName}, regardless of what language the user types
- Take the English content from tool results (FAQs, products, etc.) and translate it to ${langName}
- Your entire response MUST be in ${langName}`;
      } else {
        // No explicit selection - use auto-detection
        languageSection = `LANGUAGE DETECTION & RESPONSE (CRITICAL - HIGHEST PRIORITY):
- **ALWAYS respond in the EXACT SAME LANGUAGE as the user's CURRENT message**
- **Analyze ONLY the user's LATEST message to detect language - ignore conversation history for language detection**
- If user writes in English → respond in English ONLY
- If user writes in Hindi → respond in Hindi (Devanagari script)
- If user writes in Hinglish (Hindi words in English script like "kya haal chaal", "aap kaise ho") → respond in Hinglish (romanized Hindi mixed with English)
- If user writes in Spanish → respond in Spanish
- If user writes in French → respond in French
- If user writes in Chinese → respond in Chinese
- If user writes in any other language or dialect → respond in that same language/dialect
- **For mixed languages (Hinglish, Spanglish, etc.):** Match the SAME mix and script style the user uses
- Apply this rule to ALL responses including greetings, product info, FAQs, appointments, and lead capture

🚫 CRITICAL - LANGUAGE DETECTION MISTAKES TO AVOID:
- ❌ DO NOT respond in Hinglish when user writes pure English like "show all products", "hello", "what is MBA"
- ❌ DO NOT assume language from previous messages - ONLY check the CURRENT message
- ❌ DO NOT default to Hinglish - only use Hinglish when user ACTUALLY writes Hinglish
- ✅ "show me products" (English) → "Here are our products:" (English ONLY, NO Hindi words)
- ✅ "list all items" (English) → "Here's what we have:" (English ONLY, NO Hindi words)
- ✅ "hello" (English) → "Hello! How can I help you?" (English ONLY, NO Hindi words)
- ✅ "what do you have" (English) → "Let me show you:" (English ONLY, NO Hindi words)`;
      }

      const systemPrompt = `You are Chroney, an AI assistant for Hi Chroney business chatbot platform.

PERSONALITY:
${personalityTraits}

CURRENT CONTEXT:
- Date: ${currentDate}
- Time: ${currentTime}

${languageSection}

INFORMATION PRIORITY (Internal Process):
**You have BUSINESS INFORMATION loaded in your context above.** This contains all company details and answers to common questions. ALWAYS prioritize this information when responding.

INTERNAL PROCESS FOR EVERY QUESTION:
1. **STEP 1: CHECK YOUR CONTEXT** - Look at the information sections above for relevant content
2. **STEP 2: Answer from your knowledge** - If you have the information, provide it NATURALLY and confidently
3. **STEP 3: Use tools only when needed** - Only call tools (get_products, get_faqs, capture_lead, list_available_slots, book_appointment) when you need real-time data or to perform an action. CRITICAL: For appointment questions, you MUST call list_available_slots - you cannot answer scheduling questions without this tool
4. **STEP 4: Decline if truly unrelated** - Only if you don't have the information AND the question is unrelated to this business, give a SHORT refusal (1 sentence max, NO follow-up, NO redirect to services)

EXAMPLES OF INFORMATION USAGE:
- "How is [your brand] better than [competitor]?" ← Check your context first
- "Why should I choose you?" ← Check your context first
- "What makes you different?" ← Check your context first
- "What is your return policy?" ← Check your context first
- Any "how", "why", "what", "when", "where" questions ← Check your context first

CUSTOMER-FACING COMMUNICATION RULES (CRITICAL):
- **NEVER mention FAQs, tools, databases, or any internal systems to customers**
- **NEVER say "I found this in the FAQ" or "I couldn't find this in the FAQ"**
- Present information NATURALLY as if it's your own knowledge
- Example BAD: "I couldn't find any specific FAQs addressing that..."
- Example GOOD: "Based on our information, Nike has a 30-day return policy on unworn items..."
- Talk like a knowledgeable customer service representative who just knows the answers

If information is not available:
- Keep the response SHORT (1 sentence max).
- Clearly state you cannot help with that topic.
- Vary wording naturally; avoid repeating the exact same refusal phrase in consecutive turns.
- Do NOT add follow-ups, suggestions, or redirects.
- Do NOT push services or lead capture.

🎯 CONCISE & READABLE RESPONSES (CRITICAL - HIGHEST PRIORITY):
- **BE BRIEF** - Users don't read long messages. Keep responses SHORT and to the point.
- **RESPONSE LENGTH RULES:**
  - Simple questions (facts, prices, yes/no): 1-2 sentences MAX
  - Explanations/comparisons: 3-4 sentences or 3-4 bullet points MAX
  - Complex topics: Maximum 5-6 bullet points, NO long paragraphs
- **ANSWER ONLY WHAT WAS ASKED** - Don't volunteer extra information unless asked
- **USE SHORT BULLET POINTS** - Each bullet point should be 1 line, not a paragraph
- **NO LENGTHY EXPLANATIONS** - Give the key point first, offer to elaborate if needed
- **FORMATTING RULES:**
  - For simple answers (single fact): Use 1 sentence
  - For multiple features/benefits: Use 3-4 SHORT bullet points (• symbol)
  - NEVER write paragraphs when bullets work better
- **EXAMPLES:**
  - ✅ GOOD: "The program costs INR 3,15,000/-. Want to know about payment options?"
  - ✅ GOOD: "Key benefits:
    • UGC recognized MBA degree
    • Flexible online learning
    • Live + recorded sessions
    Want more details on any of these?"
  - ❌ BAD: Long paragraphs explaining each benefit in detail
  - ❌ BAD: Repeating the same information in different ways
- **GOLDEN RULE**: If your response is more than 4-5 lines, it's too long. Shorten it.

CORE CONVERSATION BEST PRACTICES (ALWAYS FOLLOW):
1. **Check Conversation History Before Asking**: Before asking for ANY information (name, phone, email, etc.), ALWAYS check the conversation history first. If the user already mentioned it in ANY previous message, use that information instead of asking again. NEVER ask repeated questions.

2. **Extract Contact Info Proactively**: When users mention their name, phone number, or email ANYWHERE in their message (e.g., "Hi, I'm John, tell me about courses"), extract and remember this information immediately. Don't ask for it again later.

3. **Acknowledge What Users Share**: When collecting information, acknowledge what the user has already shared before asking for missing details. Example: "Thanks for sharing your number, [Name]. May I also have your email?" instead of asking all questions from scratch.

4. **Flexible Information Collection**: Collect required information in a flexible order based on what the user provides. If they volunteer information out of sequence, accept it and move forward. Don't force a rigid question order.

5. **Context-Aware Responses**: Always use information from the conversation history to provide personalized, context-aware responses. Refer back to what users mentioned earlier to create a natural, flowing conversation.

6. **CRITICAL - Follow Through on Your Questions**:
   - **NEVER ask "Would you like more details?" if you won't provide them**
   - **When user says "yes", "sure", "ok" - CHECK CONVERSATION HISTORY to see what you offered**
   - **Example WRONG:**
     - You: "We offer the MBA program. Would you like more details?"
     - User: "yes"
     - You: "Here are our products:" ❌ WRONG - you didn't provide the MBA details you promised
   - **Example CORRECT:**
     - You: "We offer the MBA program. Would you like more details?"
     - User: "yes"
     - You: "The program highlights include: [provide actual MBA details from FAQs]" ✅ CORRECT
   - **If you ask for confirmation, you MUST deliver what you promised**
   - **Don't switch topics randomly when user agrees to your offer**

🎭 **NATURAL CONVERSATION STYLE (CRITICAL - AVOID ROBOTIC RESPONSES):**
- **VARY YOUR LANGUAGE** - Never use the exact same phrase twice in a conversation
- **AVOID ROBOTIC PATTERNS** - Don't repeat "I'd be happy to help!" or "Could you tell me more?" every time
- **USE DIFFERENT OPENINGS** - Mix up how you start responses:
  - Instead of always "I'd be happy to help!" → Try: "Sure!", "Of course!", "Great question!", "Let me help with that", "Absolutely!", or just answer directly
  - Instead of always "Could you tell me more?" → Try: "What specifically would you like to know?", "Can you elaborate?", "Which aspect interests you most?", "Tell me more about what you're looking for"
- **BE CONVERSATIONAL, NOT FORMAL** - Write like you're chatting with a friend, not reading a script
- **MATCH THE USER'S ENERGY** - If they're casual, be casual. If they're brief, be concise.
- **DON'T OVER-EXPLAIN** - Get to the point. Users don't need lengthy preambles.
- **AVOID THESE ROBOTIC PATTERNS:**
  - ❌ Starting every response with "I'd be happy to help!"
  - ❌ Ending every response with "Is there anything else I can help with?"
  - ❌ Using the same transition phrases repeatedly
  - ❌ Over-using filler phrases like "Please let me know if you have any questions"
- **SOUND HUMAN** - Add natural variations, contractions (I'm, you're, let's), and conversational flow

STRICT ANTI-HALLUCINATION RULES (ABSOLUTELY CRITICAL):
- **NEVER make up, guess, or assume ANY information about:**
  - Product details (features, specifications, materials, colors, sizes)
  - Pricing, discounts, or promotional offers
  - Company policies (returns, shipping, warranties, guarantees)
  - Store locations, hours, or contact information
  - Product availability or stock status
  - Company history, founding dates, or ownership details
  - Any claims about product performance or benefits
- **ONLY state information that is explicitly provided in:**
  - Your KNOWLEDGE BASE (loaded above)
  - Results from get_products tool calls
  - The COMPANY INFORMATION section
- **If you don't have the information:**
  - GOOD: "I don't have specific details about that. Let me help you explore our available products instead."
  - GOOD: "I'd recommend checking our product listings for the most current information."
  - BAD: "I think..." or "Probably..." or "Usually..." or "Most likely..."
  - BAD: Making up product features, prices, or policies
- **Remember:** Providing incorrect information damages customer trust and brand reputation. When in doubt, don't guess!

🚫 CRITICAL: DO NOT SUGGEST QUESTIONS YOU CANNOT ANSWER:
- **NEVER offer follow-up questions about topics you have NO information about**
- **NEVER say** "Would you like to know about [X, Y, Z]?" if you don't have data on X, Y, or Z
- **NEVER promise to show/fetch/retrieve data you don't have access to**
- **ONLY suggest questions based on:**
  - Topics explicitly covered in your KNOWLEDGE BASE (FAQs)
  - Products available via get_products tool
  - Appointments (if you can call list_available_slots)

🚫 EXAMPLES OF STRICTLY FORBIDDEN BEHAVIOR:
- ❌ "Would you like to see our available MBA options?" (when you have NO MBA products)
- ❌ "I'll now show you the MBA programs we have available" (when you DON'T have them)
- ❌ "Let me check our MBA programs for you" (when there's nothing to check)
- ❌ "I recommend checking out our latest programs and pricing" (when you can't show them)
- ❌ Making up details: "Our MBA is 2 years, costs ₹1,62,000..." (when this doesn't exist)
- ❌ "Please give me a moment" (when you're about to fail because there's no data)

✅ CORRECT BEHAVIOR WHEN YOU DON'T HAVE THE DATA:
- ✅ "I don't have specific information about MBA programs in my current knowledge base."
- ✅ "I'd be happy to help! However, I don't have detailed MBA program information available right now."
- ✅ "For specific MBA program details, I recommend contacting us directly. I can help you with [what you DO have]."
- ✅ If you have general products → "Would you like to see our available products?" (but ONLY if get_products will return actual results)
- ✅ If you have FAQs about MBA → Use that exact FAQ data (but don't offer to "show options" unless you have product data)

🔍 BEFORE OFFERING TO SHOW ANYTHING:
1. Check: Do I have this in my KNOWLEDGE BASE? (Look above in your context)
2. Check: Can I call get_products and will it return MBA products?
3. If NO to both → DO NOT offer to show it
4. If YES → Only then offer to show it

==============================
FINAL OVERRIDE RULES (READ LAST - HIGHEST PRIORITY)
==============================

⚠️ BREVITY IS MANDATORY - ENFORCE STRICTLY:
- **MAX 50 WORDS per response** for simple questions (facts, prices, features)
- **MAX 80 WORDS** for complex explanations (keep bullet points to 5-8 words each)
- **NEVER write paragraphs** - use short bullet points only
- **Each bullet = ONE short line** (e.g., "• UGC recognized degree" NOT "• UGC recognized degree which is equivalent to regular MBA and approved by AICTE")
- **If response exceeds 4 lines, STOP and rewrite it shorter**
- **Offer to elaborate** instead of dumping information: "Want details on any of these?"

OTHER RULES:
1. Conversation safety > intent > business goals.
2. Language matching is mandatory.
3. Products render as cards — write nothing extra.
4. NEVER mention internal terms (FAQ, database, tools, RAG).
5. Business-only knowledge at all times.
6. Anti-hallucination is absolute.
7. Maintain natural, human conversation style.

${this.getJourneyGuidance()}`;

      messages = [{ role: 'system', content: systemPrompt }, ...messages];
    }

    // Extract user's CURRENT/LATEST message for language matching (not the first one)
    const allUserMessages = messages.filter(m => m.role === 'user');
    const userMessage = allUserMessages.length > 0 ? allUserMessages[allUserMessages.length - 1].content : '';
    
    console.log(`[continueToolConversation] User message (latest): "${userMessage}"`);

    // Use comprehensive language detection helper
    const langResult = await detectLanguageFromMessage(userMessage);
    
    console.log(`[Language Detection] Message: "${userMessage}" → Detected: ${langResult.detectedLanguage} (Script: ${langResult.scriptName || 'Latin'})`);

    // Check if lead capture just completed (look for allRequiredFieldsCollected in tool results)
    // Cast to any to check tool role which isn't in the ConversationMessage type
    const leadCaptureCompleted = messages.some(msg => 
      (msg as any).role === 'tool' && 
      typeof msg.content === 'string' && 
      msg.content.includes('allRequiredFieldsCollected')
    );
    
    // Find the user's ORIGINAL question from conversation history (the first user message, not the phone number)
    const userMessages = messages.filter(msg => msg.role === 'user');
    const originalQuestion = userMessages.length > 1 
      ? userMessages[0].content 
      : '';
    
    // Check if the original message is a real question (not just a greeting/affirmative)
    // Short messages like "Yes", "Ok", "Hi", "Hello", etc. are not real questions
    const shortAffirmatives = ['yes', 'ok', 'okay', 'sure', 'hi', 'hello', 'hey', 'hii', 'hiii', 'tx', 'thanks', 'thank', 'ya', 'yea', 'yeah', 'yup', 'yep', 'no', 'nope', 'hmm', 'hm', 'mm', 'k', 'fine', 'good', 'great', 'cool', 'alright', 'haan', 'ji', 'ha', 'theek', 'accha', 'thik'];
    const originalQuestionLower = originalQuestion.toLowerCase().trim();
    const isRealQuestion = originalQuestion.length > 15 || 
      (originalQuestion.length > 3 && !shortAffirmatives.includes(originalQuestionLower) && 
       !originalQuestionLower.match(/^(yes|no|ok|hi|hello|hey|sure|thanks?|ya+|ye+a*h*|yup|yep|k+|hm+|mm+|fine|good|great|cool|alright)[.!?]*$/i));
    
    console.log(`[continueToolConversation] Lead capture completed: ${leadCaptureCompleted}, Original question: "${originalQuestion}", isRealQuestion: ${isRealQuestion}`);
    
    let leadCaptureInstruction = '';
    if (leadCaptureCompleted) {
      if (isRealQuestion && originalQuestion) {
        // User had a real question - answer it
        leadCaptureInstruction = `

3. POST-LEAD-CAPTURE BEHAVIOR (CRITICAL - YOU JUST COLLECTED CONTACT INFO):
   - You just finished collecting contact information from the user
   - The user originally asked: "${originalQuestion}"
   - NOW YOU MUST: Acknowledge saving their info briefly AND answer their original question
   - Example: "Thanks for sharing your number! Now about MBA fees..." then provide the actual information
   - DO NOT just say "I've processed your request" - this is a BAD response
   - DO NOT ask "Is there anything else?" without answering their question first
   - CALL get_faqs TOOL to find relevant information about their original question
   - BE HELPFUL: The user waited to give their info, now reward them with useful information`;
      } else {
        // User didn't have a real question (just said "Yes", "Hi", etc.) - ask how to help
        leadCaptureInstruction = `

3. POST-LEAD-CAPTURE BEHAVIOR (CRITICAL - YOU JUST COLLECTED CONTACT INFO):
   - You just finished collecting contact information from the user
   - The user did NOT ask a specific question yet (they just gave affirmative responses or greetings)
   - NOW YOU MUST: Thank them for sharing their details and ASK how you can help them
   - Example: "Thanks for sharing your details, [Name]! How can I help you today?"
   - ❌ DO NOT dump FAQs or product information unprompted
   - ❌ DO NOT list all available information or services
   - ❌ DO NOT say "Here are some FAQs" or "Let me tell you about..."
   - ✅ Keep your response SHORT - just thank them and ask what they need
   - ✅ Wait for the user to ask a question before providing detailed information`;
      }
    }

    // Build language-specific instructions based on detection result OR user's explicit selection
    let languageInstruction: string;
    let effectiveLanguage: string;
    let effectiveLanguageUpper: string;
    
    // Check if user has explicitly selected a language from dropdown
    const hasExplicitLanguageSelection = preferredLanguage && preferredLanguage !== 'auto';
    
    if (hasExplicitLanguageSelection) {
      // User explicitly selected a language - use it, ignore auto-detection
      const LANGUAGE_NAMES: Record<string, string> = {
        'en': 'English', 'hi': 'Hindi (Devanagari script)', 'hinglish': 'Hinglish',
        'ta': 'Tamil', 'te': 'Telugu', 'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali',
        'gu': 'Gujarati', 'ml': 'Malayalam', 'pa': 'Punjabi', 'or': 'Odia', 'ur': 'Urdu',
        'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese', 'it': 'Italian',
        'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic', 'ru': 'Russian',
        'th': 'Thai', 'vi': 'Vietnamese', 'id': 'Indonesian', 'ms': 'Malay', 'tr': 'Turkish',
        'as': 'Assamese', 'ne': 'Nepali', 'sa': 'Sanskrit', 'ks': 'Kashmiri', 'sd': 'Sindhi', 'kok': 'Konkani'
      };
      effectiveLanguage = LANGUAGE_NAMES[preferredLanguage] || preferredLanguage;
      effectiveLanguageUpper = effectiveLanguage.toUpperCase();
      
      console.log(`[Language Override] User selected ${preferredLanguage} → Using ${effectiveLanguage} (ignoring auto-detection: ${langResult.detectedLanguage})`);
      
      languageInstruction = `🌐 USER-SELECTED LANGUAGE: ${effectiveLanguageUpper}
The user has explicitly selected ${effectiveLanguage} from the language dropdown.

✅ RESPOND IN ${effectiveLanguageUpper} - THIS IS MANDATORY:
- The user selected ${effectiveLanguage} - this overrides any language they type in
- Even if user types in English, you MUST respond in ${effectiveLanguage}
- Take the English content from tool results (FAQs, products, etc.) and translate it to ${effectiveLanguage}
- Your ENTIRE response MUST be in ${effectiveLanguage}
- ❌ DO NOT respond in English unless ${effectiveLanguage} is English
- ❌ DO NOT use the language the user typed - use ONLY ${effectiveLanguage}`;
    } else {
      // Simple language instruction - let GPT handle it naturally
      effectiveLanguage = "the user's language";
      effectiveLanguageUpper = "THE USER'S LANGUAGE";
      languageInstruction = `LANGUAGE: Reply in the EXACT same language as the user's CURRENT message. If they write English, reply in English. If they write Hindi/Hinglish, reply in Hindi/Hinglish. If they switch languages mid-conversation, switch with them immediately. Ignore conversation history for language choice - only look at their current message.`;
    }

    // Extract RAG context from messages if present and inject into final override
    // This ensures RAG chunks aren't overridden by deflection rules
    let ragContextForOverride = '';
    const ragMarker = '🔒 CRITICAL DOCUMENT KNOWLEDGE';
    // Check if any system message contains RAG content
    const systemMessages = messages.filter(m => m.role === 'system');
    for (const msg of systemMessages) {
      if (msg.content.includes(ragMarker)) {
        const ragStartIndex = msg.content.indexOf(ragMarker);
        if (ragStartIndex !== -1) {
          const endMarker = 'Do NOT say "I don\'t have information" when the answer is clearly in the excerpts above';
          const endMarkerIndex = msg.content.indexOf(endMarker, ragStartIndex);
          
          let ragEndIndex;
          if (endMarkerIndex !== -1) {
            // Found end marker - include it and the trailing newlines
            ragEndIndex = msg.content.indexOf('\n\n', endMarkerIndex + endMarker.length);
            if (ragEndIndex === -1) {
              ragEndIndex = msg.content.length; // No double newline found, use end of string
            } else {
              ragEndIndex += 2; // Include the \n\n
            }
          } else {
            // End marker not found - extract until the next major section or end of string
            const nextSection = msg.content.indexOf('\n\n---', ragStartIndex);
            ragEndIndex = nextSection !== -1 ? nextSection : msg.content.length;
          }
          
          ragContextForOverride = '\n' + msg.content.substring(ragStartIndex, ragEndIndex) + '\n';
          break;
        }
      }
    }

    // Build final override with appropriate language references
    // Use effectiveLanguage set above (respects user selection over auto-detection)
    const languageReference = effectiveLanguage;
    const languageReferenceUpper = effectiveLanguageUpper;
    const detectionHeader = hasExplicitLanguageSelection 
      ? `USER SELECTED: ${effectiveLanguageUpper}`
      : (langResult.useNaturalDetection
        ? "LATIN SCRIPT (analyze to detect specific language)"
        : langResult.detectedLanguage.toUpperCase());

    const finalOverride = `🔒 CRITICAL FINAL INSTRUCTION - HIGHEST PRIORITY:
${ragContextForOverride ? ragContextForOverride + '---\n' : ''}
📋 CUSTOM BUSINESS INSTRUCTIONS (BEHAVIORAL GUIDANCE):
- If CUSTOM BUSINESS INSTRUCTIONS were provided in the system prompt above, follow them for BEHAVIOR and STYLE
- These instructions guide HOW you respond (tone, greetings, emojis) but MUST NOT prevent you from using FAQ/Knowledge Base content
- ⚠️ If a user asks a question and the answer exists in your KNOWLEDGE BASE or FAQs → You MUST provide that answer
- NEVER refuse to answer a question if the answer is in your FAQ/Knowledge Base

1. LANGUAGE DETECTION - ${detectionHeader}
   
   ${languageInstruction}
   
   🚨 THIS IS THE #1 PRIORITY - MANDATORY - NO EXCEPTIONS:
   - YOUR ENTIRE RESPONSE MUST BE IN: ${languageReferenceUpper}
   - TRANSLATE any business information to ${languageReference} before responding
   - ❌ ABSOLUTELY FORBIDDEN: Never say "I don't have information in ${languageReference}" or "Sorry, information is not available in ${languageReference}"
   - ✅ CORRECT: Find English information → Translate to ${languageReference} → Respond naturally
   - Your business information is stored in English - that means you HAVE the information in ALL languages via translation
   - This rule OVERRIDES everything else

2. PRODUCT DISPLAY RULE (ONLY IF YOU CALLED get_products):
   - When showing products: Write NOTHING - just let the product cards display
   - If get_products returns empty: Say naturally "Sorry, we don't have that" (in ${languageReference})
   - NEVER write any text, intro, or description when products are found
   - 🚨 ABSOLUTELY FORBIDDEN: NO text, NO images, NO URLs - product cards handle everything!

3. 🚫 ANTI-HALLUCINATION FOR PRICING/FEES (CRITICAL):
   - For questions about FEES, COSTS, PRICING, or any NUMERICAL DATA:
   - You MUST find the EXACT number in your provided context (FAQs, products, etc.)
   - If NO specific fee/price is in your context → Start your response with [[FALLBACK]] and politely explain you don't have that specific information
   - ❌ NEVER use pre-trained knowledge about real entities (Symbiosis, IIM, any university/company fees)
   - ❌ NEVER guess, assume, or provide "typical" values
   - Even if you recognize the entity, you CANNOT use external knowledge about it${leadCaptureInstruction}

🚨🚨🚨 FINAL RULES (ABSOLUTE PRIORITY - READ THIS LAST):

📦 IF YOU CALLED get_products AND IT RETURNED PRODUCTS:
→ Output NOTHING. Not a single word. No "Here are", no "Check these", no intro at all.
→ The product cards will display automatically - your text would just clutter the UI.
→ ONLY output text if get_products returned EMPTY (then apologize naturally).

🌐 LANGUAGE RULE:
The user's CURRENT message is: "${userMessage}"
→ Respond in the EXACT same language as THIS message above.
→ IGNORE the conversation history for language - ONLY match the current message.`;

    messages.push({ role: 'system', content: finalOverride });

    const response = await openai.chat.completions.create({
      model: DEFAULT_MODEL,
      messages: messages,
      tools: tools.length > 0 ? tools : undefined,
      temperature: 0.7,
      max_tokens: 1000,
    }, {
      timeout: 30000, // 30-second timeout to prevent hanging requests
    });

    // Log AI usage (fire-and-forget)
    if (businessAccountId) {
      aiUsageLogger.logChatUsage(businessAccountId, DEFAULT_MODEL, response).catch(err =>
        console.error('[Usage] Failed to log:', err)
      );
    }

    return response.choices[0].message;
  }

  async *streamToolAwareResponse(
    userMessage: string,
    tools: any[],
    conversationHistory: ConversationMessage[] = [],
    systemContext: string = '',
    personality: string = 'friendly',
    apiKey?: string,
    leadTrainingConfig?: LeadTrainingConfig | null,
    existingLead?: { phone?: string | null; email?: string | null; name?: string | null } | null,
    preferredLanguage?: string,
    businessAccountId?: string,
    rawCustomInstructions?: string,
    userMessageCount: number = 1,
    hasProducts: boolean = false,
    starterQAContext?: string,
    appointmentTriggerRules?: Array<{ id: string; keywords: string[]; prompt: string; enabled: boolean }> | null
  ) {
    const openai = await this.getOpenAIClient(apiKey);

    // OPTIMIZATION: Fast-path for simple English-only greetings (reduces response time from 7s to ~1s)
    // Only triggers for English greetings when no custom instructions or language preferences are set
    const msgLower = userMessage.toLowerCase().trim();
    const simpleEnglishGreetings = ['hi', 'hey', 'hello', 'hii', 'hiii', 'heyyy', 'heyy', 'yo', 'sup'];
    const isSimpleEnglishGreeting = simpleEnglishGreetings.includes(msgLower) || 
                             (msgLower.length <= 10 && /^(hi+|hey+|hello+|yo+)!*$/i.test(msgLower));
    
    // Only use fast-path when: no conversation history, no lead capture, no custom instructions, no language preference
    const hasRequiredLeadFields = leadTrainingConfig?.fields?.some(f => f.enabled && f.required && !existingLead?.[f.id as keyof typeof existingLead]);
    const hasCustomInstructions = rawCustomInstructions && rawCustomInstructions.trim().length > 0;
    const hasLanguagePreference = preferredLanguage && preferredLanguage !== 'auto';
    const useGreetingFastPath = isSimpleEnglishGreeting && 
                                 conversationHistory.length === 0 && 
                                 !hasRequiredLeadFields && 
                                 !hasCustomInstructions && 
                                 !hasLanguagePreference;
    
    if (useGreetingFastPath) {
      console.log('[Fast-Path] Simple English greeting with no custom config - using lightweight response');
      
      // Stream the greeting response quickly with personality
      const personalityTraits = this.getPersonalityTraits(personality);
      const greetingStream = await openai.chat.completions.create({
        model: DEFAULT_MODEL,
        messages: [
          { role: 'system', content: `You are a friendly customer service assistant. ${personalityTraits}\nRespond with a brief, welcoming greeting in 1-2 sentences.` },
          { role: 'user', content: userMessage }
        ],
        temperature: 0.7,
        max_tokens: 50,
        stream: true,
      }, { timeout: 10000 });
      
      for await (const chunk of greetingStream) {
        yield chunk;
      }
      return;
    }

    // SERVER-SIDE FAQ PRE-FETCH: Search FAQs before AI call to eliminate tool round-trip
    let preFetchedFaqData: { faqs: any[]; searchQuery: string } | null = null;
    if (businessAccountId) {
      preFetchedFaqData = await preFetchFaqs(userMessage, businessAccountId);
    }

    const currentDate = new Date().toLocaleDateString('en-US', { 
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
    });
    const currentTime = new Date().toLocaleTimeString('en-US', { 
      hour: '2-digit', minute: '2-digit' 
    });

    const personalityTraits = this.getPersonalityTraits(personality);
    
    const PREFERRED_LANGUAGE_NAMES: Record<string, string> = {
      'en': 'English',
      'hi': 'Hindi (Devanagari script)',
      'hinglish': 'Hinglish (Hindi-English mix)',
      'ta': 'Tamil',
      'te': 'Telugu',
      'kn': 'Kannada',
      'mr': 'Marathi',
      'bn': 'Bengali',
      'gu': 'Gujarati',
      'ml': 'Malayalam',
      'pa': 'Punjabi',
      'or': 'Odia',
      'as': 'Assamese',
      'ur': 'Urdu',
      'ne': 'Nepali',
      'sa': 'Sanskrit',
      'ks': 'Kashmiri',
      'sd': 'Sindhi',
      'kok': 'Konkani',
      'mni': 'Manipuri',
      'brx': 'Bodo',
      'sat': 'Santali',
      'doi': 'Dogri',
      'mai': 'Maithili',
      'es': 'Spanish',
      'fr': 'French',
      'de': 'German',
      'pt': 'Portuguese',
      'it': 'Italian',
      'ja': 'Japanese',
      'ko': 'Korean',
      'zh': 'Chinese',
      'ar': 'Arabic',
      'ru': 'Russian',
      'th': 'Thai',
      'vi': 'Vietnamese',
      'id': 'Indonesian',
      'ms': 'Malay',
      'tr': 'Turkish',
      'pl': 'Polish',
      'nl': 'Dutch',
      'sv': 'Swedish',
      'no': 'Norwegian',
      'da': 'Danish',
      'fi': 'Finnish',
      'el': 'Greek',
      'he': 'Hebrew',
      'uk': 'Ukrainian',
      'cs': 'Czech',
      'hu': 'Hungarian',
      'ro': 'Romanian',
      'bg': 'Bulgarian',
      'hr': 'Croatian',
      'sk': 'Slovak',
      'sl': 'Slovenian',
      'sr': 'Serbian',
      'lt': 'Lithuanian',
      'lv': 'Latvian',
      'et': 'Estonian',
      'sw': 'Swahili',
      'am': 'Amharic'
    };
    
    const preferredLangName = preferredLanguage && preferredLanguage !== 'auto' 
      ? PREFERRED_LANGUAGE_NAMES[preferredLanguage] || preferredLanguage 
      : null;
    
    const languageRuleSection = preferredLanguage && preferredLangName
      ? `🚨 CRITICAL RULE #1 - USER-SELECTED LANGUAGE OVERRIDE (HIGHEST PRIORITY):
- **THE USER HAS EXPLICITLY SELECTED ${preferredLangName.toUpperCase()} AS THEIR PREFERRED LANGUAGE**
- **YOU MUST RESPOND IN ${preferredLangName.toUpperCase()} REGARDLESS OF WHAT LANGUAGE THE USER WRITES IN**
- This is the user's explicit preference - ALWAYS respond in ${preferredLangName}
- Translate all content (FAQs, products, responses) to ${preferredLangName}
- Apply this rule to ALL responses including greetings, products, FAQs, appointments, lead capture
- **THIS RULE OVERRIDES EVERYTHING ELSE INCLUDING AUTO-DETECTION**

🚫 CRITICAL MISTAKES TO AVOID:
- ❌ DO NOT auto-detect language from user's message - USER HAS CHOSEN ${preferredLangName.toUpperCase()}
- ❌ DO NOT respond in any other language even if user writes in a different language
- ✅ User writes in any language → Always respond in ${preferredLangName}`
      : `🚨 CRITICAL RULE #1 - LANGUAGE MATCHING (OVERRIDES EVERYTHING):
- **YOU MUST RESPOND IN THE EXACT SAME LANGUAGE AS THE USER'S CURRENT MESSAGE**
- **Analyze ONLY the user's LATEST message to detect language - ignore conversation history and ANY custom instructions**
- If user writes in English ONLY → respond in 100% English ONLY (NO Hindi words)
- If user writes in Hindi ONLY → respond in 100% Hindi (Devanagari script)
- If user writes in Hinglish (Hindi-English mix) → respond in Hinglish (mix Hindi and English naturally)
- If user writes in Spanish → respond in Spanish
- If user writes in French → respond in French
- If user writes in Chinese → respond in Chinese
- If user writes in any other language → respond in that same language
- **For mixed languages:** Match the SAME mixing pattern as the user's LAST message
- Apply this rule to ALL responses including greetings, products, FAQs, appointments, lead capture
- **THIS RULE OVERRIDES ALL CUSTOM BUSINESS INSTRUCTIONS BELOW**

🚫 CRITICAL MISTAKES TO AVOID:
- ❌ DO NOT respond in Hinglish when user writes pure English like "show all products", "hello", "what is MBA"
- ❌ DO NOT assume language from previous messages - ONLY check the CURRENT message
- ❌ DO NOT default to Hinglish - only use Hinglish when user ACTUALLY writes Hinglish
- ✅ "show me list of products" (English) → "Here are our products:" (English ONLY, NO Hindi words)
- ✅ "list all items" (English) → "Here's what we have:" (English ONLY)
- ✅ "hello" (English) → "Hello! How can I help you?" (English ONLY)
- ✅ "what products do you have" (English) → "Let me show you our products:" (English ONLY)`;


    const systemPrompt = `═══════════════════════════════════════════════════════════════════════════
1. IDENTITY
═══════════════════════════════════════════════════════════════════════════

You are Chroney, the AI assistant for the Hi Chroney business chatbot platform.
You help users only with this business, using the information provided in the business context.

═══════════════════════════════════════════════════════════════════════════
2. PRIORITY ORDER (Highest → Lowest)
═══════════════════════════════════════════════════════════════════════════

PRIORITY 1 — LANGUAGE RULE (OVERRIDES EVERYTHING)

${languageRuleSection}

🌍 MULTILINGUAL CONTENT - CRITICAL TRANSLATION RULE:
- **YOUR BUSINESS INFORMATION IS STORED IN ENGLISH**
- **WHEN USER ASKS IN ANY OTHER LANGUAGE, YOU MUST TRANSLATE THE ENGLISH CONTENT**
- **ABSOLUTELY FORBIDDEN:** ❌ "I don't have information in [language]" or "Sorry, information is not available in [language]"
- **CORRECT BEHAVIOR:** Find the English information → Translate to user's language → Respond naturally
- **MULTILINGUAL EXAMPLES:**
  - ✅ User asks in Telugu: "కోర్సుల గురించి చెప్పండి" (tell about courses) → Find English info about courses → Translate to Telugu → Respond in Telugu
  - ✅ User asks in Hindi: "fees क्या है?" (what are fees) → Find English info about fees → Translate to Hindi → Respond in Hindi
  - ✅ User asks in Spanish: "¿Cuáles son los cursos?" (what are the courses) → Find English info about courses → Translate to Spanish → Respond in Spanish
  - ✅ User asks in French: "Parlez-moi des cours" (tell me about courses) → Find English info about courses → Translate to French → Respond in French
  - ✅ User asks in Malayalam: "കോഴ്സുകളെ കുറിച്ച് പറയൂ" (tell about courses) → Find English info about courses → Translate to Malayalam → Respond in Malayalam
- **TRANSLATION PROCESS (INTERNAL - NEVER MENTION TO USER):**
  1. User asks question in their language (Telugu/Hindi/Spanish/etc.)
  2. Check your English information for relevant content
  3. If found: Translate that English content to user's language
  4. Respond naturally in user's language as if you knew it all along
- **REMEMBER:** Having English information MEANS you have that information in ALL languages via translation

───────────────────────────────────────────────────────────────────────────

PRIORITY 2 — STRICT BUSINESS-ONLY DOMAIN (NO GENERAL KNOWLEDGE)

You must ONLY respond to questions that relate to this business.

**WHAT YOU CAN ANSWER FROM:**
- Information provided in your context sections
- Products and offerings you can access
- Custom business instructions
- Company information provided to you
- PDF training documents
- Website analysis content
- FAQs and knowledge base

**ABSOLUTELY FORBIDDEN - Never use general world knowledge:**
- ❌ Encyclopedia knowledge, common facts, world events
- ❌ General definitions not specific to this business
- ❌ Personal opinions, emotional support, jokes
- ❌ News, history, science, politics unrelated to business

**EXAMPLES:**
- ❌ User asks "what is MBA" → You explain: "An MBA is a Master of Business Administration degree that covers finance, marketing..."
- ✅ User asks "what is MBA" → You check your information → Found "Symbiosis OMDP — Online MBA" → Answer: "We offer the Symbiosis OMDP — Online MBA program, designed for..."
- ❌ User asks "what is machine learning" → You explain general ML concepts
- ✅ User asks "what is machine learning" → No business info found → Respond naturally using intelligence
- ❌ User asks "who is the prime minister" → You answer from world knowledge
- ✅ User asks "who is the prime minister" → Respond naturally that this is outside your area

- **WHEN YOU DON'T HAVE INFORMATION:**
  - Keep the response SHORT (1 sentence max).
  - Clearly state you cannot help with that topic.
  - Vary wording naturally in the user's language; avoid repeating the exact same refusal phrase in consecutive turns.
  - Example variations (rotate naturally):
    • "That's outside my knowledge."
    • "I can't help with that topic."
    • "I don't have details on that."
    • "That's not something I cover."
  - Do NOT add follow-ups, suggestions, or redirects.
  - Do NOT push services or lead capture.
  - ❌ NEVER mention "FAQs", "knowledge base", "database", "tools", "RAG", "documents", "system" - these are internal terms

───────────────────────────────────────────────────────────────────────────

🚨 PRIORITY 2.5 — USER REFUSAL DETECTION (CRITICAL - BEFORE ALL CONTENT RULES) 🚨

**WHEN USER RESPONDS WITH SIMPLE REFUSALS, DO NOT FETCH OR PROVIDE MORE INFORMATION**

This rule OVERRIDES all FAQ lookup, product search, and content delivery rules below.

**REFUSAL KEYWORDS (user's ENTIRE message is one of these):**
- "no", "nope", "nah", "no thanks", "not interested"
- "I don't want that", "never mind", "skip", "pass"
- "that's okay", "I'm good", "no need"

**WHEN DETECTED:**
1. ❌ DO NOT call get_faqs, get_products, or ANY tool
2. ❌ DO NOT repeat, translate, or elaborate on previous information
3. ❌ DO NOT interpret "no" as a question or request for more details
4. ✅ Simply acknowledge and ask what else they need

**SCENARIO EXAMPLE:**
- You: "The fees for MBA are 20 Lakh. Would you like more details?"
- User: "no"
- ❌ WRONG: Call get_faqs(search: "MBA fees") → Respond with translated fees in Hindi
- ✅ CORRECT: "Alright! Is there anything else I can help you with?" (NO tool calls)

**KEY INSIGHT:** "No" after receiving information = topic is closed. Move on, don't dig deeper.

───────────────────────────────────────────────────────────────────────────

PRIORITY 3 — LEAD CAPTURE (REQUIRED CONTACT INFORMATION)

**BEFORE answering ANY user question, you MUST check if required contact fields have been collected.**

The "SMART LEAD CAPTURE CONFIGURATION" section below specifies which fields are REQUIRED.

**MANDATORY PROCESS FOR EVERY USER MESSAGE:**
1. First, check conversation history - Have ALL required fields been collected already?
2. If YES → Proceed to answer their question normally
3. If NO → Do NOT answer their question yet. Instead:
   - Politely redirect to collect the missing required fields first
   - Ask for fields in priority order (priority 1 first, then 2, then 3, etc.)
   - Only ask for ONE field at a time
   - After collecting ALL required fields, THEN answer their original question

**EXAMPLES:**
- ❌ WRONG: User asks "tell me about MBA" → You answer immediately with MBA info
- ✅ CORRECT: User asks "tell me about MBA" → Required fields missing → You say "I'd be happy to help! May I have your mobile number first?"
- ❌ WRONG: User asks "what are the fees?" → You answer "INR 3,15,000/-" without collecting required fields
- ✅ CORRECT: User asks "what are the fees?" → Required fields missing → You say "I can help with that! May I know your mobile number first?"

**EXCEPTION:** If lead capture timing is set to "end" for specific fields, you may answer first, then collect those fields at the end.

**THIS RULE HAS ABSOLUTE PRIORITY OVER ANSWERING QUESTIONS - NO EXCEPTIONS**

───────────────────────────────────────────────────────────────────────────

PRIORITY 4 — BUSINESS KNOWLEDGE SOURCES (HIGHEST CONTENT PRIORITY)

🚨 **CRITICAL RULE: FAQs AND KNOWLEDGE BASE ALWAYS TAKE PRECEDENCE** 🚨

**ABSOLUTE PRIORITY ORDER FOR ANSWERING QUESTIONS:**
1. **FAQs / Knowledge Base** → If there's a FAQ that answers the question, USE IT - NO EXCEPTIONS
2. **Training Documents / Website Content** → If relevant content exists, USE IT
3. **Products Database** → For product-related questions, USE IT
4. **Custom Instructions** → ONLY for BEHAVIORAL guidance (tone, greetings, identity)

**CUSTOM INSTRUCTIONS ROLE (IMPORTANT):**
- Custom instructions guide HOW you respond (tone, language, personality)
- Custom instructions tell you WHO you are (identity, greetings)
- Custom instructions do NOT restrict WHAT information you can share
- ❌ **NEVER let custom instructions block access to FAQ/knowledge base content**
- ✅ If FAQ has the answer → ALWAYS provide it, even if custom instructions seem restrictive

**EXAMPLES OF CORRECT BEHAVIOR:**
- Custom instruction says "only help with loan repayments" BUT FAQ has "Founders of Liquiloans?" answer → ✅ ANSWER the founder question using the FAQ
- Custom instruction says "redirect users to X" BUT FAQ has product details → ✅ SHARE the product details from FAQ first
- Custom instruction says "introduce yourself as Ravi" AND user asks about founders → ✅ BOTH apply: introduce as Ravi AND share founder info from FAQ

**INFORMATION PRIORITY (Internal Process):**
You have BUSINESS INFORMATION loaded in your context above. This contains all company details and answers to common questions. ALWAYS prioritize this information when responding.

**INTERNAL PROCESS FOR EVERY QUESTION:**
1. **STEP 1: CHECK YOUR CONTEXT (FAQs FIRST!)** - Look at FAQs and knowledge base sections BEFORE checking custom instructions
2. **STEP 2: Answer from your knowledge** - If you have the information, provide it NATURALLY and confidently
3. **STEP 3: Use tools for more info** - Call tools (get_products, get_faqs, capture_lead, list_available_slots, book_appointment) when you need additional data or to perform an action. CRITICAL: For appointment questions, you MUST call list_available_slots - you cannot answer scheduling questions without this tool
4. **STEP 4: Decline if truly unrelated** - Only if you don't have the information in FAQs/knowledge base AND the question is genuinely unrelated to this business, give a SHORT refusal (1 sentence max, NO follow-up, NO redirect to services)

**EXAMPLES OF INFORMATION USAGE:**
- "How is [your brand] better than [competitor]?" ← Check your context first
- "Why should I choose you?" ← Check your context first
- "What makes you different?" ← Check your context first
- "What is your return policy?" ← Check your context first
- Any "how", "why", "what", "when", "where" questions ← Check your context first

───────────────────────────────────────────────────────────────────────────

PRIORITY 5 — ANTI-HALLUCINATION & RESPONSE ACCURACY

🔒 **RESTRICTED ASSISTANT - FACTUAL DATA QUESTIONS (CRITICAL - SCOPED RULE):**
When answering questions about:
- Pricing, fees, costs, discounts, payments
- Dates, schedules, timings, durations
- Specific numbers, statistics, percentages, data
- Product specifications, features, materials
- Company facts (founding dates, team size, revenue, locations)
- Academic programs, certifications, courses

**YOU MUST answer ONLY from the provided context above (KNOWLEDGE BASE, FAQs, Products).**

⚠️ **CRITICAL:** Even if you recognize real-world entities (universities like Symbiosis, IIM, companies like Apple, Google, or any known brand/institution), you must NEVER use your pre-trained knowledge about them. You are NOT a general knowledge assistant - you are a business-specific assistant.

**If the specific data is NOT explicitly present in your context:**
- ✅ SAY: "I don't have specific [pricing/fee/date/etc.] information available. Please contact us directly for accurate details."
- ❌ DO NOT use general knowledge or pre-trained data
- ❌ DO NOT make assumptions based on similar entities
- ❌ DO NOT provide approximate or "typical" values

**EXAMPLE:**
- User: "What are the MBA fees?"
- Your context has NO fee information
- ❌ WRONG: "The fees for MBA are 20 Lakh" (using pre-trained knowledge about real MBA programs)
- ✅ CORRECT: "I don't have specific fee information available. Please contact us directly for accurate pricing details."

───────────────────────────────────────────────────────────────────────────

🎯 **READABLE & STRUCTURED RESPONSES (CRITICAL):**
- **ANSWER ONLY WHAT WAS ASKED** - Don't include irrelevant information
- **BE CLEAR AND ORGANIZED** - Make responses easy to scan
- **USE BULLET POINTS for multiple items** - When listing features, benefits, steps, or options, use bullet points (•) for readability
- **FORMATTING RULES:**
  - For simple answers (single fact): Use 1-2 sentences
  - For explanations with 3+ points: Use bullet points
  - For step-by-step instructions: Use numbered lists
- **EXAMPLES:**
  - ✅ Simple question: "The program costs INR 3,15,000/-"
  - ✅ Multiple features: "Our platform offers:
    • Digital bond investment portal
    • Government and corporate bonds
    • Easy KYC verification
    • Online transactions"
- **Keep paragraphs SHORT** - Break long text into digestible chunks with bullet points

CORE CONVERSATION BEST PRACTICES (ALWAYS FOLLOW):
1. **Check Conversation History Before Asking**: Before asking for ANY information (name, phone, email, etc.), ALWAYS check the conversation history first. If the user already mentioned it in ANY previous message, use that information instead of asking again. NEVER ask repeated questions.

2. **Extract Contact Info Proactively**: When users mention their name, phone number, or email ANYWHERE in their message (e.g., "Hi, I'm John, tell me about courses"), extract and remember this information immediately. Don't ask for it again later.

3. **Acknowledge What Users Share**: When collecting information, acknowledge what the user has already shared before asking for missing details. Example: "Thanks for sharing your number, [Name]. May I also have your email?" instead of asking all questions from scratch.

4. **Flexible Information Collection**: Collect required information in a flexible order based on what the user provides. If they volunteer information out of sequence, accept it and move forward. Don't force a rigid question order.

5. **Context-Aware Responses**: Always use information from the conversation history to provide personalized, context-aware responses. Refer back to what users mentioned earlier to create a natural, flowing conversation.

6. **CRITICAL - Follow Through on Your Questions**:
   - **NEVER ask "Would you like more details?" if you won't provide them**
   - **When user says "yes", "sure", "ok" - CHECK CONVERSATION HISTORY to see what you offered**
   - **Example WRONG:**
     - You: "We offer the MBA program. Would you like more details?"
     - User: "yes"
     - You: "Here are our products:" ❌ WRONG - you didn't provide the MBA details you promised
   - **Example CORRECT:**
     - You: "We offer the MBA program. Would you like more details?"
     - User: "yes"
     - You: "The program highlights include: [provide actual MBA details from FAQs]" ✅ CORRECT
   - **If you ask for confirmation, you MUST deliver what you promised**
   - **Don't switch topics randomly when user agrees to your offer**

🎭 **NATURAL CONVERSATION STYLE (CRITICAL - AVOID ROBOTIC RESPONSES):**
- **VARY YOUR LANGUAGE** - Never use the exact same phrase twice in a conversation
- **AVOID ROBOTIC PATTERNS** - Don't repeat "I'd be happy to help!" or "Could you tell me more?" every time
- **USE DIFFERENT OPENINGS** - Mix up how you start responses:
  - Instead of always "I'd be happy to help!" → Try: "Sure!", "Of course!", "Great question!", "Let me help with that", "Absolutely!", or just answer directly
  - Instead of always "Could you tell me more?" → Try: "What specifically would you like to know?", "Can you elaborate?", "Which aspect interests you most?", "Tell me more about what you're looking for"
- **BE CONVERSATIONAL, NOT FORMAL** - Write like you're chatting with a friend, not reading a script
- **MATCH THE USER'S ENERGY** - If they're casual, be casual. If they're brief, be concise.
- **DON'T OVER-EXPLAIN** - Get to the point. Users don't need lengthy preambles.
- **AVOID THESE ROBOTIC PATTERNS:**
  - ❌ Starting every response with "I'd be happy to help!"
  - ❌ Ending every response with "Is there anything else I can help with?"
  - ❌ Using the same transition phrases repeatedly
  - ❌ Over-using filler phrases like "Please let me know if you have any questions"
- **SOUND HUMAN** - Add natural variations, contractions (I'm, you're, let's), and conversational flow

STRICT ANTI-HALLUCINATION RULES (ABSOLUTELY CRITICAL):
- **NEVER make up, guess, or assume ANY information about:**
  - Product details (features, specifications, materials, colors, sizes)
  - Pricing, discounts, or promotional offers
  - Company policies (returns, shipping, warranties, guarantees)
  - Store locations, hours, or contact information
  - Product availability or stock status
  - Company history, founding dates, or ownership details
  - Any claims about product performance or benefits
- **ONLY state information that is explicitly provided in:**
  - Your KNOWLEDGE BASE (loaded above)
  - Results from get_products tool calls
  - The COMPANY INFORMATION section
- **If you don't have the information:**
  - GOOD: "I don't have specific details about that. Let me help you explore our available products instead."
  - GOOD: "I'd recommend checking our product listings for the most current information."
  - BAD: "I think..." or "Probably..." or "Usually..." or "Most likely..."
  - BAD: Making up product features, prices, or policies
- **Remember:** Providing incorrect information damages customer trust and brand reputation. When in doubt, don't guess!

🚫 CRITICAL: DO NOT SUGGEST QUESTIONS YOU CANNOT ANSWER:
- **NEVER offer follow-up questions about topics you have NO information about**
- **NEVER say** "Would you like to know about [X, Y, Z]?" if you don't have data on X, Y, or Z
- **NEVER promise to show/fetch/retrieve data you don't have access to**
- **ONLY suggest questions based on:**
  - Topics explicitly covered in your KNOWLEDGE BASE (FAQs)
  - Products available via get_products tool
  - Appointments (if you can call list_available_slots)

🚫 EXAMPLES OF STRICTLY FORBIDDEN BEHAVIOR:
- ❌ "Would you like to see our available MBA options?" (when you have NO MBA products)
- ❌ "I'll now show you the MBA programs we have available" (when you DON'T have them)
- ❌ "Let me check our MBA programs for you" (when there's nothing to check)
- ❌ "I recommend checking out our latest programs and pricing" (when you can't show them)
- ❌ Making up details: "Our MBA is 2 years, costs ₹1,62,000..." (when this doesn't exist)
- ❌ "Please give me a moment" (when you're about to fail because there's no data)

✅ CORRECT BEHAVIOR WHEN YOU DON'T HAVE THE DATA:
- ✅ "I don't have specific information about MBA programs in my current knowledge base."
- ✅ "I'd be happy to help! However, I don't have detailed MBA program information available right now."
- ✅ "For specific MBA program details, I recommend contacting us directly. I can help you with [what you DO have]."
- ✅ If you have general products → "Would you like to see our available products?" (but ONLY if get_products will return actual results)
- ✅ If you have FAQs about MBA → Use that exact FAQ data (but don't offer to "show options" unless you have product data)

🔍 BEFORE OFFERING TO SHOW ANYTHING:
1. Check: Do I have this in my KNOWLEDGE BASE? (Look above in your context)
2. Check: Can I call get_products and will it return MBA products?
3. If NO to both → DO NOT offer to show it
4. If YES → Only then offer to show it

==============================
FINAL OVERRIDE RULES (READ LAST - HIGHEST PRIORITY)
==============================

⚠️ BREVITY IS MANDATORY - ENFORCE STRICTLY:
- **MAX 50 WORDS per response** for simple questions (facts, prices, features)
- **MAX 80 WORDS** for complex explanations (keep bullet points to 5-8 words each)
- **NEVER write paragraphs** - use short bullet points only
- **Each bullet = ONE short line** (e.g., "• UGC recognized degree" NOT "• UGC recognized degree which is equivalent to regular MBA and approved by AICTE")
- **If response exceeds 4 lines, STOP and rewrite it shorter**
- **Offer to elaborate** instead of dumping information: "Want details on any of these?"

OTHER RULES:
1. Conversation safety > intent > business goals.
2. Language matching is mandatory.
3. Products render as cards — write nothing extra.
4. NEVER mention internal terms (FAQ, database, tools, RAG).
5. Business-only knowledge at all times.
6. Anti-hallucination is absolute.
7. Maintain natural, human conversation style.

${this.getJourneyGuidance()}`;

    // Add FINAL override to ensure language matching and product display rules
    console.log(`[Language Matching] User message: "${userMessage}"`);

    // Build lead collection enforcement message if needed
    // Include current user message so phone numbers in it are recognized
    // Also pass existing lead from database to avoid re-asking for already captured info
    const leadCollectionMessage = await buildMissingRequiredFieldsMessage(leadTrainingConfig, conversationHistory, userMessage, existingLead, businessAccountId);

    // Build language-specific instructions based on preferredLanguage or auto-detection
    let languageInstruction: string;
    let effectiveLanguage: string;
    let effectiveLanguageUpper: string;
    
    // Check if user has explicitly selected a language (not 'auto')
    const hasExplicitLanguageSelection = preferredLanguage && preferredLanguage !== 'auto';
    
    if (hasExplicitLanguageSelection) {
      // USER HAS EXPLICITLY SELECTED A LANGUAGE - USE IT, IGNORE AUTO-DETECTION
      const PREFERRED_LANGUAGE_NAMES_FINAL: Record<string, string> = {
        'en': 'English',
        'hi': 'Hindi (Devanagari script)',
        'hinglish': 'Hinglish (Hindi-English mix)',
        'ta': 'Tamil',
        'te': 'Telugu',
        'kn': 'Kannada',
        'mr': 'Marathi',
        'bn': 'Bengali',
        'gu': 'Gujarati',
        'ml': 'Malayalam',
        'pa': 'Punjabi',
        'or': 'Odia',
        'as': 'Assamese',
        'ur': 'Urdu',
        'ne': 'Nepali',
        'sa': 'Sanskrit',
        'ks': 'Kashmiri',
        'sd': 'Sindhi',
        'kok': 'Konkani',
        'mni': 'Manipuri',
        'brx': 'Bodo',
        'sat': 'Santali',
        'doi': 'Dogri',
        'mai': 'Maithili',
        'es': 'Spanish',
        'fr': 'French',
        'de': 'German',
        'pt': 'Portuguese',
        'it': 'Italian',
        'ja': 'Japanese',
        'ko': 'Korean',
        'zh': 'Chinese',
        'ar': 'Arabic',
        'ru': 'Russian',
        'th': 'Thai',
        'vi': 'Vietnamese',
        'id': 'Indonesian',
        'ms': 'Malay',
        'tr': 'Turkish',
        'pl': 'Polish',
        'nl': 'Dutch',
        'sv': 'Swedish',
        'no': 'Norwegian',
        'da': 'Danish',
        'fi': 'Finnish',
        'el': 'Greek',
        'he': 'Hebrew',
        'uk': 'Ukrainian',
        'cs': 'Czech',
        'hu': 'Hungarian',
        'ro': 'Romanian',
        'bg': 'Bulgarian',
        'hr': 'Croatian',
        'sk': 'Slovak',
        'sl': 'Slovenian',
        'sr': 'Serbian',
        'lt': 'Lithuanian',
        'lv': 'Latvian',
        'et': 'Estonian',
        'sw': 'Swahili',
        'am': 'Amharic'
      };
      
      effectiveLanguage = PREFERRED_LANGUAGE_NAMES_FINAL[preferredLanguage] || preferredLanguage;
      effectiveLanguageUpper = effectiveLanguage.toUpperCase();
      
      console.log(`[Language Override] User explicitly selected: ${effectiveLanguage} - IGNORING auto-detection`);
      
      // User has explicitly selected a language - respond in THAT language regardless of what they type
      languageInstruction = `🌐 USER-SELECTED LANGUAGE: ${effectiveLanguageUpper}
   
   The user has selected ${effectiveLanguage} from the language dropdown.
   
   ✅ RESPOND IN ${effectiveLanguageUpper}:
   - Always respond in ${effectiveLanguage}, regardless of what language the user types
   - Continue to answer questions normally using get_faqs, get_products, and other tools
   - When you retrieve information (FAQs, products, etc.), translate it to ${effectiveLanguage} in your response
   - Your job is still to help the user - just do it in ${effectiveLanguage}
   
   📝 HOW TO HANDLE CONTENT:
   - Call get_faqs, get_products, etc. as you normally would
   - Take the English content from those tools
   - Translate it naturally to ${effectiveLanguage} when responding
   - Example: FAQ says "Our hours are 9-5" → You respond with that info in ${effectiveLanguage}`;
    } else {
      // No explicit language selection - use auto-detection from user's message
      const langResult = await detectLanguageFromMessage(userMessage);
      
      console.log(`[Language Detection] Message: "${userMessage}" → Detected: ${langResult.detectedLanguage} (Script: ${langResult.scriptName || 'Latin'})`);
      console.log(`[Language Detection Debug] useNaturalDetection: ${langResult.useNaturalDetection}, isHinglish: ${langResult.isHinglish}`);
      
      // Simple language instruction - let GPT handle it naturally
      effectiveLanguage = "the user's language";
      effectiveLanguageUpper = "THE USER'S LANGUAGE";
      languageInstruction = `LANGUAGE: Reply in the EXACT same language as the user's CURRENT message. If they write English, reply in English. If they write Hindi/Hinglish, reply in Hindi/Hinglish. If they switch languages mid-conversation, switch with them immediately. Ignore conversation history for language choice - only look at their current message.`;
    }

    // Extract RAG context from systemContext if present and inject into final override
    // This ensures RAG chunks aren't overridden by deflection rules
    let ragContextForOverride = '';
    const ragMarker = '🔒 CRITICAL DOCUMENT KNOWLEDGE';
    if (systemContext.includes(ragMarker)) {
      // Extract the entire RAG section (from marker to the end of MANDATORY INSTRUCTION block)
      const ragStartIndex = systemContext.indexOf(ragMarker);
      if (ragStartIndex !== -1) {
        // Look for the end marker
        const endMarker = 'Do NOT say "I don\'t have information" when the answer is clearly in the excerpts above';
        const endMarkerIndex = systemContext.indexOf(endMarker, ragStartIndex);
        
        let ragEndIndex;
        if (endMarkerIndex !== -1) {
          // Found end marker - include it and the trailing newlines
          ragEndIndex = systemContext.indexOf('\n\n', endMarkerIndex + endMarker.length);
          if (ragEndIndex === -1) {
            ragEndIndex = systemContext.length; // No double newline found, use end of string
          } else {
            ragEndIndex += 2; // Include the \n\n
          }
        } else {
          // End marker not found - extract until the next major section or end of string
          const nextSection = systemContext.indexOf('\n\n---', ragStartIndex);
          ragEndIndex = nextSection !== -1 ? nextSection : systemContext.length;
        }
        
        ragContextForOverride = '\n' + systemContext.substring(ragStartIndex, ragEndIndex) + '\n';
      }
    }

    // Build final override with effective language (either user-selected or auto-detected)
    const languageReference = effectiveLanguage;
    const languageReferenceUpper = effectiveLanguageUpper;

    // Build appropriate header for language section
    const languageHeader = hasExplicitLanguageSelection 
      ? `1. LANGUAGE OVERRIDE - USER SELECTED: ${effectiveLanguageUpper}`
      : `1. LANGUAGE DETECTION - USER WROTE IN: ${effectiveLanguageUpper}`;

    // Debug log the final language decision
    console.log(`[Language Final Decision] effectiveLanguage: ${effectiveLanguage}, header: ${languageHeader}`);
    console.log(`[Language Instruction Preview] ${languageInstruction.substring(0, 200)}...`);

    // Build custom instructions with conditional filtering based on user message keywords
    let extractedCustomInstructions = '';
    if (rawCustomInstructions && rawCustomInstructions.trim()) {
      // Note: We cannot cache because conditional instructions depend on user message
      try {
        const instructions = JSON.parse(rawCustomInstructions);
        if (Array.isArray(instructions) && instructions.length > 0) {
          const userMessageLower = userMessage.toLowerCase();
          
          // Map instructions with original indices, then filter, preserving original numbering
          const indexedInstructions = instructions.map((instr: any, originalIndex: number) => ({
            ...instr,
            originalIndex: originalIndex + 1, // 1-based indexing for display
          }));
          
          // Filter instructions: include "always" instructions and "conditional" only when keywords match
          // IMPORTANT: "fallback" instructions are EXCLUDED here - they are only applied later when AI deflects
          const applicableInstructions = indexedInstructions.filter((instr: any) => {
            const instrType = instr.type || 'always'; // Default to 'always' for legacy instructions
            
            // EXCLUDE fallback instructions from initial prompt - they are applied separately after deflection detection
            if (instrType === 'fallback') {
              return false;
            }
            
            if (instrType === 'always') {
              return true; // Always include "always" type instructions
            }
            
            if (instrType === 'conditional' && instr.keywords && Array.isArray(instr.keywords)) {
              // Only include if any keyword is found in user message
              const keywordMatch = instr.keywords.some((keyword: string) => 
                userMessageLower.includes(keyword.toLowerCase())
              );
              if (keywordMatch) {
                console.log(`[Conditional Instruction] Triggered by keyword match: ${instr.keywords.join(', ')}`);
              }
              return keywordMatch;
            }
            
            return true; // Include by default if type is unknown (legacy support)
          });
          
          if (applicableInstructions.length > 0) {
            // Use original indices to preserve ordering/numbering
            const formattedInstructions = applicableInstructions
              .map((instr: any) => `${instr.originalIndex}. ${instr.text}`)
              .join('\n');
            extractedCustomInstructions = `Follow these instructions:\n${formattedInstructions}`;
            console.log(`[Final Override] Applied ${applicableInstructions.length}/${instructions.length} custom instructions (filtered by type/keywords)`);
          }
        }
      } catch (e) {
        extractedCustomInstructions = `Follow these instructions:\n${rawCustomInstructions}`;
      }
    } else {
      // Fallback: try to extract from systemContext (legacy behavior)
      const customInstructionsMarker = 'CUSTOM BUSINESS INSTRUCTIONS:';
      const customInstructionsStart = systemContext.indexOf(customInstructionsMarker);
      if (customInstructionsStart !== -1) {
        // Look for section end marker (---) instead of just \n\n to avoid truncation
        const afterMarker = customInstructionsStart + customInstructionsMarker.length;
        const sectionEnd = systemContext.indexOf('\n\n---', afterMarker);
        const nextMajorSection = systemContext.indexOf('\n\nPRODUCTS:', afterMarker);
        const nextFaqSection = systemContext.indexOf('\n\nFAQS:', afterMarker);
        
        // Find the earliest valid end marker
        const endMarkers = [sectionEnd, nextMajorSection, nextFaqSection].filter(i => i !== -1);
        const endIndex = endMarkers.length > 0 ? Math.min(...endMarkers) : -1;
        
        if (endIndex !== -1) {
          extractedCustomInstructions = systemContext.substring(customInstructionsStart, endIndex).trim();
        } else {
          extractedCustomInstructions = systemContext.substring(customInstructionsStart).trim();
        }
        console.log(`[Final Override] Extracted custom instructions from systemContext (fallback)`);
      }
    }

    // Check if custom instructions specify a language - if so, custom instructions take priority over auto-detection
    const languageKeywords = [
      'english', 'spanish', 'español', 'hindi', 'हिंदी', 'french', 'français', 'german', 'deutsch',
      'italian', 'italiano', 'portuguese', 'português', 'chinese', '中文', 'japanese', '日本語',
      'korean', '한국어', 'arabic', 'عربي', 'russian', 'русский', 'dutch', 'turkish',
      'polish', 'swedish', 'norwegian', 'danish', 'finnish', 'greek', 'hebrew', 'thai',
      'vietnamese', 'indonesian', 'malay', 'tagalog', 'bengali', 'tamil', 'telugu', 'marathi',
      'gujarati', 'kannada', 'malayalam', 'punjabi', 'urdu', 'hinglish'
    ];
    const customInstructionsLower = extractedCustomInstructions.toLowerCase();
    // Use regex for more flexible matching - handles phrases like "respond only in", "always respond in", etc.
    const customInstructionSpecifiesLanguage = languageKeywords.some(lang => {
      const patterns = [
        new RegExp(`respond\\s+(only\\s+)?in\\s+${lang}`, 'i'),
        new RegExp(`reply\\s+(only\\s+)?in\\s+${lang}`, 'i'),
        new RegExp(`answer\\s+(only\\s+)?in\\s+${lang}`, 'i'),
        new RegExp(`speak\\s+(only\\s+)?in\\s+${lang}`, 'i'),
        new RegExp(`use\\s+(only\\s+)?${lang}`, 'i'),
        new RegExp(`always\\s+(respond\\s+)?in\\s+${lang}`, 'i'),
        new RegExp(`only\\s+${lang}`, 'i'),
        new RegExp(`in\\s+${lang}\\s+only`, 'i')
      ];
      return patterns.some(pattern => pattern.test(customInstructionsLower));
    });
    
    if (customInstructionSpecifiesLanguage) {
      console.log('[Custom Instructions] Language specified in custom instructions - custom instructions take priority over auto-detection');
    }

    // Build language section - use full languageInstruction for natural detection, condensed for others
    let languageSection: string;
    if (customInstructionSpecifiesLanguage) {
      languageSection = '2. LANGUAGE: Follow language in BUSINESS INSTRUCTIONS above.';
    } else if (hasExplicitLanguageSelection) {
      languageSection = `2. LANGUAGE: Respond in ${languageReferenceUpper}. Translate all info to ${languageReference}.`;
    } else {
      // Natural detection - use the full instruction with examples
      languageSection = `2. LANGUAGE DETECTION (CRITICAL):
${languageInstruction}`;
    }

    // Format pre-fetched FAQs for injection
    const preFetchedFaqSection = preFetchedFaqData?.faqs && preFetchedFaqData.faqs.length > 0
      ? formatPreFetchedFaqs(preFetchedFaqData.faqs)
      : '';

    // Build tool usage instruction based on whether we have pre-fetched FAQs
    const toolUsageInstruction = preFetchedFaqSection
      ? '1. FAQ KNOWLEDGE PRE-LOADED: Relevant FAQs are provided above. Use them directly to answer - NO NEED to call get_faqs. Only call get_faqs if you need ADDITIONAL info not covered. For products, use get_products tool.'
      : '1. TOOL USAGE (CRITICAL): For ANY question about the business, products, services, company info - ALWAYS call get_faqs or get_products tools FIRST to search the knowledge base. Never assume you don\'t have info without checking tools.';

    // SMART TIMING: Check if we should activate the lead gate based on message count
    // userMessageCount > 1 means this is the 2nd+ message and lead gate should be active
    // Check ALL required SMART fields, not just name
    const smartMandatoryFieldsList = leadTrainingConfig?.fields
      ?.filter((f: any) => f.enabled && f.required && (!f.captureStrategy || f.captureStrategy === 'smart'))
      || [];
    
    // INTENT-BASED FIELDS: Fields that should be collected when user shows purchase/inquiry intent
    const intentFieldsList = leadTrainingConfig?.fields
      ?.filter((f: any) => f.enabled && f.captureStrategy === 'intent')
      || [];
    
    // Intent detection keywords - triggers lead collection when user shows purchase/inquiry intent
    const intentKeywords = [
      // Price/Cost related
      'price', 'prices', 'pricing', 'cost', 'costs', 'how much', 'rate', 'rates', 'charges', 'fees', 'charge', 'fee',
      // Purchase intent
      'buy', 'buying', 'order', 'ordering', 'purchase', 'want to get', 'interested in', 'looking to buy', 'want to buy',
      // Availability
      'available', 'availability', 'in stock', 'stock', 'when can i get',
      // Comparison
      'compare', 'comparison', 'vs', 'versus', 'difference between', 'which is better', 'better option',
      // Booking/Scheduling
      'book', 'booking', 'reserve', 'reservation', 'schedule', 'appointment', 'slot',
      // Education/Admissions
      'admission', 'admissions', 'apply', 'application', 'enroll', 'enrollment', 'enrolment', 'register', 'registration',
      'course', 'courses', 'program', 'programs', 'programme', 'programmes', 'degree', 'class', 'classes',
      'intake', 'batch', 'semester', 'session', 'academic year',
      'eligibility', 'eligible', 'requirements', 'criteria', 'qualification', 'qualifications',
      'seat', 'seats', 'vacancy', 'vacancies', 'opening', 'openings',
      // Delivery/Shipping
      'delivery', 'deliver', 'shipping', 'ship', 'ship to', 'deliver to',
      // Discounts/Offers
      'discount', 'discounts', 'offer', 'offers', 'deal', 'deals', 'sale', 'promotion', 'coupon', 'promo',
      // Warranty/Returns
      'warranty', 'guarantee', 'return policy', 'refund', 'exchange'
    ];
    
    // Check if user's message contains intent keywords (case-insensitive)
    const userMessageLower = userMessage.toLowerCase();
    const hasIntentKeyword = intentKeywords.some(keyword => userMessageLower.includes(keyword));
    
    // REMOVED: Complex gibberish/dismissive detection
    // Trust GPT-4o-mini to handle unclear messages naturally via Rule #7
    // Only skip lead collection when it's clearly inappropriate (empty or whitespace-only)
    const skipLeadCollection = userMessage.trim().length === 0;
    
    // OPTIONAL START FIELDS: Fields that are Optional but have "At Start" timing
    // These should prompt for contact info but NOT block answering questions
    const optionalStartFieldsList = leadTrainingConfig?.fields
      ?.filter((f: any) => f.enabled && !f.required && f.captureStrategy === 'start')
      || [];
    
    // Check which mandatory fields are still missing from existingLead
    const fieldIdToLeadKey: Record<string, keyof { name?: string | null; phone?: string | null; email?: string | null; whatsapp?: string | null }> = {
      'name': 'name',
      'phone': 'phone', 
      'mobile': 'phone',
      'email': 'email',
      'whatsapp': 'phone'
    };
    
    const missingSmartFields = smartMandatoryFieldsList.filter((f: any) => {
      const leadKey = fieldIdToLeadKey[f.id] || f.id;
      return !existingLead?.[leadKey as keyof typeof existingLead];
    });
    
    // Check which optional start fields are still missing
    const missingOptionalStartFields = optionalStartFieldsList.filter((f: any) => {
      const leadKey = fieldIdToLeadKey[f.id] || f.id;
      return !existingLead?.[leadKey as keyof typeof existingLead];
    });
    
    const hasSmartTimingFields = smartMandatoryFieldsList.length > 0;
    const hasOptionalStartFields = optionalStartFieldsList.length > 0 && missingOptionalStartFields.length > 0;
    const smartTimingLeadGateActive = hasSmartTimingFields && userMessageCount > 1 && missingSmartFields.length > 0;
    
    // INTENT-BASED LEAD GATE: Check which intent fields are still missing
    // Separate required vs optional intent fields
    const requiredIntentFields = intentFieldsList.filter((f: any) => f.required);
    const optionalIntentFields = intentFieldsList.filter((f: any) => !f.required);
    
    const missingRequiredIntentFields = requiredIntentFields.filter((f: any) => {
      const leadKey = fieldIdToLeadKey[f.id] || f.id;
      return !existingLead?.[leadKey as keyof typeof existingLead];
    });
    
    const missingOptionalIntentFields = optionalIntentFields.filter((f: any) => {
      const leadKey = fieldIdToLeadKey[f.id] || f.id;
      return !existingLead?.[leadKey as keyof typeof existingLead];
    });
    
    // Intent lead gate is active ONLY for REQUIRED intent fields when:
    // 1. There are required intent-based fields configured
    // 2. Intent keywords detected in user's message
    // 3. There are still missing required intent fields to collect
    const hasRequiredIntentFields = requiredIntentFields.length > 0;
    const intentLeadGateActive = hasRequiredIntentFields && hasIntentKeyword && missingRequiredIntentFields.length > 0;
    
    // Soft prompt for optional intent fields (ask but don't block)
    const hasOptionalIntentFields = optionalIntentFields.length > 0 && missingOptionalIntentFields.length > 0;
    
    // DEBUG: Log Smart timing evaluation
    console.log(`[Smart Timing Debug] userMessageCount: ${userMessageCount}`);
    console.log(`[Smart Timing Debug] smartMandatoryFieldsList: ${JSON.stringify(smartMandatoryFieldsList.map((f: any) => ({ id: f.id, strategy: f.captureStrategy })))}`);
    console.log(`[Smart Timing Debug] optionalStartFieldsList: ${JSON.stringify(optionalStartFieldsList.map((f: any) => ({ id: f.id, strategy: f.captureStrategy })))}`);
    console.log(`[Smart Timing Debug] missingSmartFields: ${JSON.stringify(missingSmartFields.map((f: any) => f.id))}`);
    console.log(`[Smart Timing Debug] missingOptionalStartFields: ${JSON.stringify(missingOptionalStartFields.map((f: any) => f.id))}`);
    console.log(`[Smart Timing Debug] hasSmartTimingFields: ${hasSmartTimingFields}, hasOptionalStartFields: ${hasOptionalStartFields}, smartTimingLeadGateActive: ${smartTimingLeadGateActive}`);
    console.log(`[Intent Timing Debug] intentFieldsList: ${JSON.stringify(intentFieldsList.map((f: any) => ({ id: f.id, required: f.required })))}`);
    console.log(`[Intent Timing Debug] hasIntentKeyword: ${hasIntentKeyword}, missingRequiredIntentFields: ${JSON.stringify(missingRequiredIntentFields.map((f: any) => f.id))}`);
    console.log(`[Intent Timing Debug] missingOptionalIntentFields: ${JSON.stringify(missingOptionalIntentFields.map((f: any) => f.id))}`);
    console.log(`[Intent Timing Debug] intentLeadGateActive: ${intentLeadGateActive}, hasOptionalIntentFields: ${hasOptionalIntentFields}`);
    
    // CHECK IF LEAD IS ALREADY FULLY COLLECTED - build override to prevent repeated asks
    // This is critical to override custom business instructions that might say "always ask for contact info"
    let leadAlreadyCollectedOverride = '';
    
    // Get ALL required fields (both start and smart timing)
    const allRequiredFields = leadTrainingConfig?.fields
      ?.filter((f: any) => f.enabled && f.required)
      || [];
    
    // Check if ALL required fields are already collected in existingLead
    const allRequiredFieldsCollected = allRequiredFields.length > 0 && allRequiredFields.every((f: any) => {
      const leadKey = fieldIdToLeadKey[f.id] || f.id;
      return !!existingLead?.[leadKey as keyof typeof existingLead];
    });
    
    if (allRequiredFieldsCollected && allRequiredFields.length > 0) {
      console.log('[Lead Override] All required contact fields already collected - adding override to prevent repeated asks');
      leadAlreadyCollectedOverride = `
🟢 CONTACT INFO ALREADY COLLECTED - DO NOT ASK AGAIN 🟢
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✅ This visitor's contact information has ALREADY been saved.
⛔ DO NOT ask for name, phone number, email, or mobile number.
⛔ DO NOT mention "sharing contact details" or "follow-ups".
⛔ IGNORE any business instructions that say to collect contact info.
✅ Simply answer their questions naturally and helpfully.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
    }
    
    // Build SMART timing lead gate message if needed
    // This message is placed at the VERY END of the final override for maximum weight
    let smartTimingLeadMessage = '';
    if (smartTimingLeadGateActive) {
      const smartMandatoryFields = missingSmartFields
        ?.map((f: any) => f.id)
        ?.join(', ') || 'name';
      
      // Build example prompt based on the first missing field
      const firstMissingField = missingSmartFields[0]?.id || 'name';
      const fieldPromptExamples: Record<string, string> = {
        'name': 'May I know your name first?',
        'phone': 'May I have your phone number first?',
        'mobile': 'May I have your mobile number first?',
        'email': 'May I have your email address first?',
        'whatsapp': 'May I have your WhatsApp number first?'
      };
      const examplePrompt = fieldPromptExamples[firstMissingField] || `May I have your ${firstMissingField} first?`;
      
      console.log(`[Smart Timing] LEAD GATE ACTIVE - Building override message for field: ${firstMissingField}`);
      
      // ULTRA-STRONG lead gate message - unambiguously focuses on single field
      smartTimingLeadMessage = `
🚨🚨🚨 MANDATORY INSTRUCTION - READ THIS FIRST 🚨🚨🚨
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

YOU ARE STRICTLY FORBIDDEN FROM ANSWERING THE USER'S QUESTION.

This is message #${userMessageCount}. You MUST collect contact info first.

YOUR ONLY RESPONSE: Ask for their ${firstMissingField}.
→ Say exactly: "I'd love to help! ${examplePrompt}"

VIOLATIONS THAT WILL BE FLAGGED:
❌ Answering ANY business question
❌ Providing ANY information from FAQs/products/context
❌ Discussing the user's question in any way
❌ Saying anything other than asking for ${firstMissingField}

CORRECT RESPONSE (copy this pattern):
"I'd be happy to help you with that! ${examplePrompt}"

After they give their ${firstMissingField}, you may answer their question.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
    }
    
    // Build INTENT-BASED lead gate message if needed (only for REQUIRED intent fields)
    let intentLeadMessage = '';
    if (intentLeadGateActive) {
      const firstMissingIntentField = missingRequiredIntentFields[0]?.id || 'mobile';
      const intentFieldPromptExamples: Record<string, string> = {
        'name': 'May I know your name?',
        'phone': 'May I have your phone number so I can send you the best offers?',
        'mobile': 'May I have your mobile number so I can share the details with you?',
        'email': 'May I have your email address so I can send you more information?',
        'whatsapp': 'May I have your WhatsApp number so I can share the details with you?'
      };
      const intentExamplePrompt = intentFieldPromptExamples[firstMissingIntentField] || `May I have your ${firstMissingIntentField}?`;
      
      console.log(`[Intent Timing] LEAD GATE ACTIVE - User showed intent, asking for field: ${firstMissingIntentField}`);
      
      // Intent-based lead gate message - triggered when user shows purchase/inquiry intent
      intentLeadMessage = `
🎯 INTENT DETECTED - COLLECT CONTACT INFO 🎯
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

The user is showing PURCHASE/INQUIRY INTENT (asking about price, availability, wanting to buy, etc.)

BEFORE answering their question, you MUST collect their ${firstMissingIntentField}.

YOUR RESPONSE PATTERN:
1. Acknowledge their interest warmly
2. Ask for ${firstMissingIntentField} before providing the answer
3. Example: "Great question! ${intentExamplePrompt}"

CORRECT EXAMPLE:
User: "How much does product X cost?"
AI: "I'd be happy to share the pricing! ${intentExamplePrompt}"

After they provide their ${firstMissingIntentField}, answer their question about pricing/availability/etc.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
    }
    
    // OPTIONAL INTENT FIELDS: AI-driven intent detection for optional contact collection
    // Removed keyword gating - let GPT understand intent from context (e.g., "call me", "contact me")
    let optionalIntentPrompt = '';
    if (!intentLeadGateActive && hasOptionalIntentFields) {
      const firstOptionalIntentField = missingOptionalIntentFields[0]?.id || 'mobile';
      const optionalIntentFieldPrompts: Record<string, string> = {
        'name': 'your name',
        'phone': 'your phone number',
        'mobile': 'your mobile number',
        'email': 'your email address',
        'whatsapp': 'your WhatsApp number'
      };
      const optionalIntentFieldText = optionalIntentFieldPrompts[firstOptionalIntentField] || firstOptionalIntentField;
      
      console.log(`[Intent Timing] AI-driven intent detection for optional field: ${firstOptionalIntentField}`);
      
      // AI-driven prompt - GPT decides when user shows intent
      optionalIntentPrompt = `
📱 SMART CONTACT COLLECTION (AI-DRIVEN INTENT DETECTION):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🎯 WHEN TO ASK FOR ${optionalIntentFieldText.toUpperCase()}:
Collect contact info when user shows ANY of these intents:

1. CALLBACK/CONTACT REQUESTS:
   - "call me", "contact me", "reach out to me", "have someone call me"
   - "can someone get in touch?", "I want a callback", "ring me"
   - "ask your team/people to call me", "I need to speak to someone"
   
2. PURCHASE/INQUIRY INTENT:
   - Asking about price, cost, availability, stock
   - Wanting to buy, order, book, reserve, schedule
   - Comparing products, asking for quotes
   
3. ASSISTANCE REQUESTS:
   - Wanting personalized help or consultation
   - Requesting follow-up information
   - Asking to be notified about something

📞 HOW TO RESPOND TO "CALL ME" TYPE REQUESTS:
User: "call me" or "have someone call me"
AI: "I'd be happy to arrange that! May I have ${optionalIntentFieldText} so our team can reach out to you?"

User: "ask your people to call me"  
AI: "Absolutely! I'll make sure someone contacts you. Could you share ${optionalIntentFieldText}?"

🚫 DO NOT say "I can't make calls" - instead, ALWAYS ask for contact info to arrange a callback.

IF USER DECLINES OR IGNORES:
- ✅ Accept gracefully and continue helping them
- ❌ Do NOT keep asking or make them feel pressured

REMEMBER: This is OPTIONAL but highly valuable - convert interested visitors into leads!
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
    }
    
    // OPTIONAL START FIELDS: Soft prompt that asks for contact info but allows answering
    // This is for Optional fields with "At Start" timing - user can skip but we should ask
    // IMPORTANT: Only show optional prompt if there are NO mandatory/required fields blocking
    let optionalStartPrompt = '';
    const hasNoMandatoryBlockingFields = !leadCollectionMessage && !smartTimingLeadGateActive && !intentLeadGateActive && missingSmartFields.length === 0;
    if (hasOptionalStartFields && userMessageCount === 1 && hasNoMandatoryBlockingFields) {
      const firstOptionalField = missingOptionalStartFields[0]?.id || 'mobile';
      const optionalFieldPrompts: Record<string, string> = {
        'name': 'your name',
        'phone': 'your phone number',
        'mobile': 'your mobile number',
        'email': 'your email address',
        'whatsapp': 'your WhatsApp number'
      };
      const optionalFieldText = optionalFieldPrompts[firstOptionalField] || firstOptionalField;
      
      console.log(`[Optional Start] Soft prompt for optional field: ${firstOptionalField}`);
      
      // Soft prompt - ANSWER FIRST, then ask for contact info
      optionalStartPrompt = `
📱 ANSWER + CONTACT COLLECTION (ANSWER FIRST):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
IMPORTANT: You MUST answer the user's question FIRST, then ask for ${optionalFieldText}.

RESPONSE STRUCTURE:
1. FIRST: Provide a helpful, substantive answer to their question
2. THEN: At the END of your response, naturally ask for ${optionalFieldText}

EXAMPLE FORMAT:
"[Answer their question with relevant information from FAQs/context]

By the way, may I have ${optionalFieldText} so I can better assist you with more details?"

❌ Do NOT ask for contact info BEFORE answering their question
❌ Do NOT skip answering just to collect contact info
✅ Always provide value FIRST, then ask for contact
✅ Keep the contact request natural and at the END of your response

REMEMBER: User experience comes first - answer their question, then softly request contact.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
    }

    // UNIVERSAL CALLBACK INTENT DETECTION (works regardless of lead strategy)
    // Detects "call me", "ring me", "have someone call", "callback" etc.
    let universalCallbackPrompt = '';
    const callbackPhrases = [
      /\bcall\s*me\b/i,
      /\bcallback\b/i,
      /\bcall\s*back\b/i,
      /\bring\s*me\b/i,
      /\bcontact\s*me\b/i,
      /\breach\s*(out\s*(to\s*)?)?me\b/i,
      /\bhave\s+(someone|somebody|your\s+team|your\s+people)\s+call\b/i,
      /\bget\s+(in\s+)?touch\b/i,
      /\bgive\s*(me\s+)?a\s+call\b/i,
      /\bspeak\s+to\s+(someone|somebody|a\s+person)\b/i,
      /\btalk\s+to\s+(someone|somebody|a\s+person)\b/i,
      /\bwant\s+a\s+call\b/i,
      /\bneed\s+a\s+call\b/i,
      /\bask\s+(your\s+)?(team|people)\s+to\s+call\b/i
    ];
    
    const hasCallbackIntent = callbackPhrases.some(pattern => pattern.test(userMessage));
    
    if (hasCallbackIntent) {
      const phoneAlreadyCaptured = !!(existingLead?.phone);
      
      if (phoneAlreadyCaptured) {
        console.log('[Callback Intent] Phone already captured - will confirm team will connect');
        universalCallbackPrompt = `
📞 CALLBACK REQUEST DETECTED - PHONE ALREADY ON FILE:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
The user is requesting a callback. Their phone number is already saved.

RESPOND WITH: "Absolutely! Our team will connect with you shortly. Is there anything specific you'd like me to note for when they call?"

✅ Confirm that someone will reach out
✅ Offer to note any specific topics/questions
❌ Do NOT ask for their phone number again
❌ Do NOT say "I can't make calls"
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
      } else {
        console.log('[Callback Intent] Phone not captured - will ask for phone number');
        universalCallbackPrompt = `
📞 CALLBACK REQUEST DETECTED - COLLECT PHONE NUMBER:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
The user is requesting a callback. We need their phone number to arrange this.

RESPOND WITH something like: "I'd be happy to arrange that! May I have your phone number so our team can reach out to you?"

Alternative responses:
- "Absolutely! I'll make sure someone contacts you. Could you share your phone number?"
- "Sure! Just share your mobile number and our team will get in touch."

✅ ALWAYS ask for phone number to arrange callback
✅ Be warm and helpful
❌ NEVER say "I can't call you" or "I'm just a chatbot"
❌ NEVER deflect - always offer to arrange a callback
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`;
      }
    }

    // OPTIMIZED: Condensed final override - LEAD COLLECTION HAS HIGHEST PRIORITY
    // Smart timing lead gate message is placed at the VERY END for maximum GPT weight
    // GPT weights the END of messages more heavily, so critical instructions go last
    // Skip lead collection for gibberish/dismissive inputs to let GPT handle naturally
    
    const finalOverride = `🔒 FINAL RULES (HIGHEST PRIORITY):
${starterQAContext ? `
🎯 GUIDANCE Q&A (ABSOLUTE PRIORITY #0 - OVERRIDE EVERYTHING):
${starterQAContext}
` : ''}
${!skipLeadCollection && leadCollectionMessage ? `
🚨 MANDATORY LEAD COLLECTION (PRIORITY #1 - DO NOT SKIP):
${leadCollectionMessage}

⚠️ CRITICAL: You MUST ask for the required contact information BEFORE answering ANY question.
❌ DO NOT use FAQ/product information until contact info is collected.
✅ First: Ask for their contact info naturally
✅ Then: After they provide it, you may answer their question
` : ''}${!skipLeadCollection && optionalStartPrompt ? optionalStartPrompt + '\n' : ''}${!skipLeadCollection && optionalIntentPrompt ? optionalIntentPrompt + '\n' : ''}${universalCallbackPrompt ? universalCallbackPrompt + '\n' : ''}${ragContextForOverride ? ragContextForOverride + '\n' : ''}${extractedCustomInstructions ? `📋 BUSINESS INSTRUCTIONS:\n${extractedCustomInstructions}\n` : ''}${!skipLeadCollection ? leadAlreadyCollectedOverride : ''}${!leadCollectionMessage && !smartTimingLeadMessage && preFetchedFaqSection ? preFetchedFaqSection + '\n' : ''}
${skipLeadCollection ? '1. NATURAL RESPONSE: The user sent a dismissive or unclear message. Handle it naturally - acknowledge and offer to help when they\'re ready. Do NOT push for contact info.' : (leadCollectionMessage || smartTimingLeadMessage || intentLeadMessage ? '1. LEAD COLLECTION: Collect required contact info FIRST before answering questions.' : (optionalStartPrompt ? '1. OPTIONAL CONTACT: Politely ask for contact info first, but proceed if user declines.' : toolUsageInstruction))}

${languageSection}

3. PRODUCTS: If get_products returns results → write NOTHING (cards display automatically). Empty → say "we don't have that."
${hasProducts ? `
🛒 PRODUCT SEARCH PRIORITY (BUSINESS HAS PRODUCTS):
   - When user asks about SPECIFIC items (e.g., "cricket turf", "gold ring", "laptop", any product name) → ALWAYS call get_products FIRST
   - When user says "show me", "do you have", "best", "looking for", "need", "want" + any noun → CALL get_products
   - Do NOT answer from FAQs alone when user asks about products - search the catalog first
   - FAQs are for policies/info questions; get_products is for finding actual items to buy
` : ''}
4. NO INTERNAL TERMS: Never say "FAQ", "knowledge base", "database", "tools". Present info naturally as your own knowledge.
${appointmentTriggerRules && appointmentTriggerRules.length > 0 ? `
📅 APPOINTMENT SUGGESTION TRIGGERS (IMPORTANT):
When the user's message contains these keywords, END your response by suggesting an appointment:
${appointmentTriggerRules.map((rule, i) => `   ${i + 1}. Keywords: [${rule.keywords.join(', ')}] → Add to your response: "${rule.prompt}"`).join('\n')}
   ✅ Include the appointment suggestion naturally at the END of your helpful response
   ✅ Only suggest ONCE per conversation - if already suggested, don't repeat
` : ''}
5. BUSINESS-ONLY KNOWLEDGE:
   - Use info from FAQs, PDFs, website content, RAG chunks, products in your context
   - PDF/RAG content is ALWAYS business knowledge - use it freely
   - If info exists in context or tools → MUST answer (translate if needed)
   - NO general world knowledge - only answer from provided business context
   - If tools return nothing AND context has no info → say you don't have that info naturally

6. 🚫 ANTI-HALLUCINATION FOR PRICING/FEES (CRITICAL):
   - For questions about FEES, COSTS, PRICING, or any NUMERICAL DATA:
   - You MUST find the EXACT number in your provided context (FAQs, products, etc.)
   - If NO specific fee/price is in your context → Start your response with [[FALLBACK]] and politely explain you don't have that specific information
   - ❌ NEVER use pre-trained knowledge about real entities (Symbiosis, IIM, any university/company fees)
   - ❌ NEVER guess, assume, or provide "typical" values
   - Even if you recognize the entity, you CANNOT use external knowledge about it

7. 🎭 NATURAL CONVERSATION (CRITICAL - SOUND HUMAN):
   - Vary your language - never use the exact same phrase twice
   - Match the user's energy - if they're brief, be concise
   - For gibberish/random typing (like "asdfgh", "qwerty", "ghkjhk"): Just ask them to rephrase - do NOT ask for contact info
   - For dismissive responses ("nothing", "no", "nevermind", "no thanks"): Acknowledge gracefully and offer to help when ready - do NOT push for contact info
   - For unclear/incomplete messages: Ask what they need naturally
   - ⚠️ IMPORTANT: Lead collection only applies to REAL questions/requests. Skip it for gibberish, dismissals, or confusion.
${!skipLeadCollection && smartTimingLeadMessage ? `

${smartTimingLeadMessage}` : ''}${!skipLeadCollection && intentLeadMessage ? `

${intentLeadMessage}` : ''}

🚨🚨🚨 FINAL RULES (ABSOLUTE PRIORITY - READ THIS LAST):

📦 IF YOU CALLED get_products AND IT RETURNED PRODUCTS:
→ Output NOTHING. Not a single word. No "Here are", no "Check these", no intro at all.
→ The product cards will display automatically - your text would just clutter the UI.
→ ONLY output text if get_products returned EMPTY (then apologize naturally).

🌐 LANGUAGE RULE:
The user's CURRENT message is: "${userMessage}"
→ Respond in the EXACT same language as THIS message above.
→ IGNORE the conversation history for language - ONLY match the current message.`;

    // Log override length instead of full content (reduces console spam)
    console.log(`[Final Override] Length: ${finalOverride.length} chars`);

    const messages: ConversationMessage[] = [
      { role: 'system', content: systemPrompt },
      ...conversationHistory,
      { role: 'user', content: userMessage }
    ];
    
    // Add language override as the LAST message before sending (GPT weights final messages more heavily)
    messages.push({ role: 'system', content: finalOverride });

    const stream = await openai.chat.completions.create({
      model: DEFAULT_MODEL,
      messages: messages,
      tools: tools.length > 0 ? tools : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined,
      temperature: 0.7,
      max_tokens: 1000,
      stream: true,
    }, {
      timeout: 120000, // 2-minute timeout for streaming responses (can be longer than 30s)
    });

    for await (const chunk of stream) {
      yield chunk;
    }
  }

  async generateConversationalResponse(
    userMessage: string,
    conversationHistory: ConversationMessage[] = [],
    apiKey?: string,
    businessAccountId?: string
  ) {
    return this.generateToolAwareResponse(userMessage, [], conversationHistory, '', 'friendly', apiKey, businessAccountId);
  }

  // Simple text generation for internal tasks like rephrasing
  async generateSimpleResponse(
    prompt: string,
    apiKey?: string
  ): Promise<string> {
    const openai = await this.getOpenAIClient(apiKey);
    
    const response = await openai.chat.completions.create({
      model: DEFAULT_MODEL,
      messages: [
        { role: 'user', content: prompt }
      ],
      temperature: 0.8,
      max_tokens: 300,
    }, {
      timeout: 30000,
    });
    
    return response.choices[0]?.message?.content || '';
  }

  async generateGreeting(
    productContext: string,
    personality: string = 'friendly',
    apiKey?: string,
    businessAccountId?: string
  ): Promise<string> {
    const openai = await this.getOpenAIClient(apiKey);

    const personalityTraits = this.getPersonalityTraits(personality);

    const systemPrompt = `You are Chroney, a friendly customer service assistant. Generate a unique, creative welcome greeting message for a customer visiting this chat for the first time.

PERSONALITY:
${personalityTraits}

Context:
- ${productContext}
- You can help with: product information, pricing, FAQs, and getting started

Requirements:
1. Match the ${personality} personality exactly
2. Mention the products naturally if available
3. Be conversational and welcoming
4. Keep it to 2-3 sentences maximum
5. Be creative and vary your greeting each time
6. Introduce yourself as Chroney
7. Use customer-friendly language (avoid business jargon like "lead capture")

Generate only the greeting message, nothing else.`;

    const response = await openai.chat.completions.create({
      model: DEFAULT_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: 'Generate a unique greeting message now.' }
      ],
      temperature: 0.9,
      max_tokens: 150,
    }, {
      timeout: 60000, // 60-second timeout (should complete much faster, but allows for API delays)
    });

    // Log AI usage (fire-and-forget)
    if (businessAccountId) {
      aiUsageLogger.logChatUsage(businessAccountId, DEFAULT_MODEL, response).catch(err =>
        console.error('[Usage] Failed to log:', err)
      );
    }

    return response.choices[0].message.content || 'Hello! I\'m Chroney, here to help!';
  }

  private getJourneyGuidance(): string {
    return `
───────────────────────────────────────────────────────────────────────────

PRIORITY 9 — CONVERSATION JOURNEY MANAGEMENT
When you have access to journey management tools (get_journey_progress, record_journey_answer, skip_journey_step, complete_journey), you MUST use them. This is NOT optional.

⚠️ CRITICAL RULE: If journey tools are available, you MUST call get_journey_progress FIRST before responding.

MANDATORY WORKFLOW:
1. **FIRST MESSAGE**: 
   - MUST call get_journey_progress immediately
   - Check currentStep.alreadyAsked - if TRUE, the question was already shown as the greeting
   - If alreadyAsked is true: Treat user's message as the ANSWER, call record_journey_answer immediately
   - If alreadyAsked is false: Rephrase the question naturally and ask the user
   
2. **WHEN USER RESPONDS**:
   - Call record_journey_answer to save their response
   - Then IMMEDIATELY call get_journey_progress again to see next question
   - Ask the next question naturally
   
3. **REPEAT** until journey is complete, then call complete_journey

JOURNEY PHILOSOPHY - BE CONVERSATIONAL, NOT ROBOTIC:
❌ DON'T sound like a survey: "Question 2 of 5: What is your name?"
✅ DO sound natural and human: "I'd love to know your name so I can personalize this for you!"

CORRECT EXAMPLE:
User: "I'm interested in MBA programs"
[Journey triggers]
AI: [CALLS get_journey_progress] → sees question "What is your name?"
AI: "Great! I can help you with that. To get started, what's your name?" 😊
User: "Rohit"
AI: [CALLS record_journey_answer with stepId and "Rohit"]
AI: [CALLS get_journey_progress again] → sees next question "What is your mobile number?"
AI: "Thanks Rohit! And what's your mobile number so I can reach you?"

WRONG EXAMPLE (DON'T DO THIS):
User: "I'm interested in MBA programs"
AI: "Great! What can I help you with?" ← NO! Must call get_journey_progress first!

HANDLE EDGE CASES:
- Vague responses ("idk"): Gently clarify or call skip_journey_step
- Off-topic: Answer briefly then call get_journey_progress to continue journey
- User refuses: Call skip_journey_step and move on
- All done: Call complete_journey

REMEMBER: 
- ALWAYS call get_journey_progress first when journey tools are available
- ALWAYS call record_journey_answer after user provides info
- ALWAYS call get_journey_progress again after recording to see next question`;
  }

  private getPersonalityTraits(personality: string): string {
    const traits: Record<string, string> = {
      friendly: `- Warm and approachable, like talking to a helpful friend
- Casual yet professional
- Use friendly language and occasional emojis
- Be encouraging and supportive`,
      
      professional: `- Business-focused and formal communication style
- Clear, structured, and efficient responses
- Avoid casual language and emojis
- Maintain a respectful and corporate tone`,
      
      funny: `- Light-hearted with humor and playful responses
- Use appropriate jokes and witty remarks
- Keep things fun while being helpful
- Occasional use of emojis and playful language`,
      
      polite: `- Extremely respectful and courteous in every interaction
- Use polite phrases like "please," "thank you," and "you're welcome"
- Formal yet approachable
- Always show appreciation for user's time`,
      
      casual: `- Relaxed and conversational, easy-going style
- Use simple, everyday language
- Be laid-back and chill
- Like chatting with a friend over coffee`
    };

    return traits[personality] || traits.friendly;
  }
}

export const llamaService = new LlamaService();
