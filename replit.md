# AI Chroney

## Overview
AI Chroney is a full-stack AI-powered business workspace application designed to streamline business operations with intelligent automation. It provides user authentication, robust business account management, and advanced product management capabilities. The platform integrates with e-commerce solutions like Shopify and leverages AI services from OpenAI to offer a dynamic and efficient workspace. The primary goal is to enhance user interaction, automate lead management, and simplify complex workflows, aiming to be a comprehensive solution for businesses looking to integrate AI into their customer engagement and operational strategies.

## User Preferences
I prefer detailed explanations of significant changes or decisions.
I want to be asked before major architectural changes or external integrations are implemented.
I value iterative development, with clear communication at each stage.
I prefer that the agent focuses on completing the current task thoroughly before moving to the next.
Please ensure that any new features are accompanied by relevant updates to documentation or usage instructions.

## System Architecture
The application features a React frontend built with Vite, utilizing TailwindCSS for styling and Radix UI components for a consistent and accessible user interface. The backend is an Express.js server written in TypeScript, providing a robust API layer. PostgreSQL is used as the primary database, managed with Drizzle ORM for type-safe and efficient data interaction. Authentication is handled via session-based mechanisms using Passport.js.

Key architectural decisions include:
- **Flexible Multi-Product Architecture**: SuperAdmin can enable any combination of products per business account using checkbox-based selection. Core products include Chroney Chat (AI chatbot), WhatsApp AI Agent (lead capture), and Jewelry Showcase (visual search). Each product can be independently enabled/disabled with proper feature gating.
- **Independent Feature Flags**: `chroneyEnabled` controls Chat features separately from `productTier`, allowing granular product control. Sidebar navigation dynamically shows/hides items based on enabled products.
- **AI-Driven Conversation Flow**: The system prioritizes AI for decision-making in conversation flows, moving away from complex rule-based logic to enable more natural and contextual interactions. This allows for dynamic responses in areas like post-capture conversations and spam detection.
- **Visual UI for Workflows**: Features like the interactive appointment calendar and form-based journeys provide visual components for user interaction, reducing cognitive load and improving user experience compared to purely conversational inputs.
- **Modular Journey System**: Supports both "conversational" and "form" journey types. Form journeys offer structured, visual inputs for data collection, while conversational journeys provide a more natural, AI-driven chat experience. Includes "Skip to Step" conditional branching for form journeys - when a specific answer is selected (dropdown/radio), the user can be jumped directly to a specified step, skipping intermediate steps. Skip targets are validated to be within bounds.
- **Scalable Lead Management**: Integrates comprehensive lead capture, deduplication, and synchronization capabilities, including advanced custom field mappings for external CRM systems like LeadSquared.
- **WhatsApp Conversations**: View-only message history feature using stored webhook data from MSG91, grouped by sender phone number. Located in the WhatsApp section's Conversations tab.
- **Smart Lead Capture Settings**: Configurable lead capture criteria for WhatsApp AI Agent:
  - Enable/disable lead capture while still storing all messages for conversation history
  - Require specific fields (name, phone, email) before creating a lead
  - Set minimum extracted fields threshold (hardcoded to 1)
  - Messages not meeting criteria get status "message_only" (visible in Conversations, hidden from Leads)
  - Per-business OpenAI key for AI extraction (fetched from database, not global env var)
- **WhatsApp AI Auto-Reply**: Automatic AI-powered responses to incoming WhatsApp messages:
  - Uses same business context as chatbot (knowledge base vector search, FAQs, custom prompts)
  - Configurable via WhatsApp Settings UI with enable/disable toggle
  - Requires MSG91 Integrated Number ID for sending outgoing messages
  - Messages stored with direction field ('incoming' | 'outgoing') for conversation history
  - Conversation view displays messages with visual distinction (green for outgoing, gray for incoming)
  - Service fetches fresh settings on each request to ensure latest configuration is used
- **Optimized Performance**: Incorporates caching and compression for static assets and API responses to enhance load times and overall application responsiveness.
- **Chat Widget Visual Search**: Embed chat uses Google Vision Warehouse for visual product search via `/api/chat/widget/visual-search` endpoint. Supports configurable match thresholds and display mode (percentage vs labels). Security includes path traversal prevention and domain allowlist for SSRF protection. Includes image cropping UI (ChatImageCropOverlay component) that allows users to select a specific area before searching, with "Search", "Full Image", and "Cancel" options.
- **Virtual Try-On**: AI-powered feature allowing customers to see how jewelry looks on them. Users upload a selfie, select a product, and the AI generates a realistic preview of them wearing the item. Uses Google Nano Banana Pro (Gemini Image API) with multi-image prompting for accurate placement. Supports customized prompts per jewelry type (necklace, earring, ring, bangle/bracelet). Controlled by `tryOnEnabled` setting in widget settings. Results displayed inline in chat with download option.
- **Visual Menu Navigation (Menu Builder)**: Allows businesses to configure structured, hierarchical navigation menus for their chat widget instead of direct chat. Supports any business type (courses, products, services). Features include:
  - Welcome screen with customizable message, avatar, and quick action chips
  - Hierarchical menu items with icons, colors, and multiple action types (navigate, chat, url, phone, form)
  - Navigation stack with back button for browsing menu levels
  - Search/filter functionality when items exceed 5
  - Persistent CTA button for key actions (call, chat, link)
  - Toggle to switch between menu mode and direct chat mode
  - Auto-shows menu mode for new visitors, preserves chat history for returning visitors
  - Accessed via More Features > Menu Builder in admin sidebar
- **Group Training Menu Builder**: SuperAdmins can configure menu settings once at the group level and publish to all member accounts. Located in Group Training > Menu Builder tab:
  - Menu config (enabled, welcome message, avatar, persistent CTA) stored in `account_group_training.menuConfig`
  - Menu items stored in `account_group_training.menuItems` as JSON array
  - Publishing uses ID mapping to preserve parent-child hierarchy when copying to member accounts
  - `menuLastAppliedAt` timestamp tracks when menu settings were last pushed

## External Dependencies
- **Shopify**: E-commerce platform integration for product and business account management.
- **OpenAI**: AI services (e.g., GPT-4o-mini) for natural language processing, conversation generation, spam detection, and intelligent decision-making within the application.
- **PostgreSQL**: Relational database for persistent storage, including the `pgvector` extension for vector embeddings.
- **LeadSquared**: CRM integration for lead synchronization, including dynamic field mapping and group-level configuration.
- **MSG91**: SMS/WhatsApp gateway for receiving and processing messages, enabling WhatsApp AI agent functionality.
- **Passport.js**: Authentication middleware for session management.
- **Vite**: Frontend build tool.
- **TailwindCSS**: Utility-first CSS framework.
- **Radix UI**: Unstyled UI component library.
- **Drizzle ORM**: TypeScript ORM for PostgreSQL.