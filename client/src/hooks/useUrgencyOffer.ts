import { useState, useEffect, useCallback, useRef } from "react";

interface UrgencyOfferSettings {
  countdownDurationMinutes: number;
  discountType: string;
  discountValue: number;
  headline: string;
  description: string;
  ctaButtonText: string;
  dismissButtonText: string;
  successMessage: string;
  phoneInputLabel: string;
  phoneInputPlaceholder: string;
  requirePhone: boolean;
  showReminderAfterDismiss: boolean;
}

interface ActiveOffer {
  offerId: string;
  settings: UrgencyOfferSettings;
  startedAt: string;
  expiresAt: string;
}

interface UseUrgencyOfferProps {
  businessAccountId: string | undefined;
  sessionId: string;
  enabled?: boolean;
}

const STORAGE_KEY_PREFIX = "urgency_offer_";
const VISITOR_ID_KEY = "urgency_visitor_id";

function generateUUID(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

function getPersistentVisitorId(): string {
  try {
    let visitorId = localStorage.getItem(VISITOR_ID_KEY);
    if (!visitorId) {
      visitorId = generateUUID();
      localStorage.setItem(VISITOR_ID_KEY, visitorId);
    }
    return visitorId;
  } catch {
    return generateUUID();
  }
}

export function useUrgencyOffer({
  businessAccountId,
  enabled = true,
  sessionId,
}: UseUrgencyOfferProps) {
  const [activeOffer, setActiveOffer] = useState<ActiveOffer | null>(null);
  const [isDismissed, setIsDismissed] = useState(false);
  const [isRedeemed, setIsRedeemed] = useState(false);
  const [isInitialized, setIsInitialized] = useState(false);
  const pendingMessagesRef = useRef<string[]>([]);

  const visitorId = getPersistentVisitorId();
  const storageKey = `${STORAGE_KEY_PREFIX}${businessAccountId}_${visitorId}`;

  // Initialize - check for existing active offer
  useEffect(() => {
    if (!businessAccountId || !visitorId || isInitialized) return;

    const initializeOffer = async () => {
      // First check localStorage for redeemed or dismissed state
      const storedData = localStorage.getItem(storageKey);
      if (storedData) {
        try {
          const parsed = JSON.parse(storedData);
          // If offer was redeemed, NEVER show again (permanent)
          if (parsed.isRedeemed) {
            setIsRedeemed(true);
            setIsInitialized(true);
            return; // User already redeemed - never show offer again
          }
          // If offer was dismissed locally, keep it dismissed until expired
          if (parsed.isDismissed && parsed.expiresAt) {
            const expiresAt = new Date(parsed.expiresAt).getTime();
            if (expiresAt > Date.now()) {
              // Offer was dismissed and hasn't expired yet - stay dismissed
              setActiveOffer({
                offerId: parsed.offerId,
                settings: parsed.settings,
                startedAt: parsed.startedAt,
                expiresAt: parsed.expiresAt,
              });
              setIsDismissed(true);
              setIsInitialized(true);
              return; // Skip server check - user dismissed this offer
            } else {
              // Offer expired - clear localStorage
              localStorage.removeItem(storageKey);
            }
          }
        } catch (e) {
          localStorage.removeItem(storageKey);
        }
      }
      
      try {
        const response = await fetch(
          `/api/urgency-offer/active?businessAccountId=${encodeURIComponent(businessAccountId)}&visitorToken=${encodeURIComponent(visitorId)}`
        );

        if (response.ok) {
          const serverOffer = await response.json();
          
          if (serverOffer.hasActiveOffer) {
            // If server says offer was redeemed, persist that state and don't show
            if (serverOffer.status === 'redeemed') {
              setIsRedeemed(true);
              localStorage.setItem(storageKey, JSON.stringify({ isRedeemed: true }));
              setIsInitialized(true);
              return;
            }
            
            const expiresAt = new Date(serverOffer.expiresAt).getTime();
            
            if (expiresAt > Date.now()) {
              const validatedOffer: ActiveOffer = {
                offerId: serverOffer.offerId,
                settings: serverOffer.settings,
                startedAt: serverOffer.startedAt,
                expiresAt: serverOffer.expiresAt,
              };
              setActiveOffer(validatedOffer);
              localStorage.setItem(storageKey, JSON.stringify(validatedOffer));
              
              if (serverOffer.status === 'dismissed') {
                setIsDismissed(true);
              }
            } else {
              localStorage.removeItem(storageKey);
            }
          }
        }
      } catch (error) {
        console.error("Error fetching active offer:", error);
      }
      
      // Check for pending offers that need settings retry
      const pendingKey = `${storageKey}_pending`;
      const pendingData = localStorage.getItem(pendingKey);
      if (pendingData && !activeOffer) {
        try {
          const pending = JSON.parse(pendingData);
          if (pending.offerId && pending.expiresAt) {
            const expiresAt = new Date(pending.expiresAt).getTime();
            if (expiresAt > Date.now()) {
              // Retry settings fetch for pending offer
              const settingsResponse = await fetch(`/api/urgency-offer/settings/public?businessAccountId=${businessAccountId}`);
              if (settingsResponse.ok) {
                const settingsData = await settingsResponse.json();
                const newOffer: ActiveOffer = {
                  offerId: pending.offerId,
                  settings: settingsData,
                  startedAt: pending.startedAt,
                  expiresAt: pending.expiresAt,
                };
                setActiveOffer(newOffer);
                localStorage.setItem(storageKey, JSON.stringify(newOffer));
                localStorage.removeItem(pendingKey);
              }
            } else {
              localStorage.removeItem(pendingKey);
            }
          }
        } catch (e) {
          localStorage.removeItem(pendingKey);
        }
      }
      
      setIsInitialized(true);
    };

    initializeOffer();
  }, [businessAccountId, visitorId, storageKey, isInitialized, activeOffer]);

  // Check a single message for purchase intent
  const checkMessageIntent = useCallback(async (message: string) => {
    // Don't check if we already have an offer, redeemed, or dismissed
    if (activeOffer || isDismissed || isRedeemed) return;
    if (!businessAccountId || !enabled) return;
    
    // If not initialized yet, queue for later
    if (!isInitialized) {
      pendingMessagesRef.current.push(message);
      return;
    }

    // Helper to fetch and display offer settings
    const fetchAndDisplayOffer = async (offerData: { offerId: string; startedAt: string; expiresAt: string }, retriesLeft: number): Promise<void> => {
      try {
        const settingsResponse = await fetch(`/api/urgency-offer/settings/public?businessAccountId=${businessAccountId}`);
        
        if (settingsResponse.ok) {
          const settingsData = await settingsResponse.json();
          const newOffer: ActiveOffer = {
            offerId: offerData.offerId,
            settings: settingsData,
            startedAt: offerData.startedAt,
            expiresAt: offerData.expiresAt,
          };
          setActiveOffer(newOffer);
          localStorage.setItem(storageKey, JSON.stringify(newOffer));
          localStorage.removeItem(`${storageKey}_pending`); // Clear pending
        } else if (retriesLeft > 0) {
          setTimeout(() => fetchAndDisplayOffer(offerData, retriesLeft - 1), 2000);
        }
      } catch (error) {
        console.error("Error fetching offer settings:", error);
        if (retriesLeft > 0) {
          setTimeout(() => fetchAndDisplayOffer(offerData, retriesLeft - 1), 2000);
        }
      }
    };

    // Check intent with retries
    const checkIntent = async (retriesLeft: number): Promise<void> => {
      try {
        const response = await fetch("/api/urgency-offer/check-intent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            businessAccountId,
            visitorToken: visitorId,
            conversationHistory: [{ role: "user", content: message }],
          }),
        });

        if (!response.ok) {
          if (retriesLeft > 0) {
            setTimeout(() => checkIntent(retriesLeft - 1), 2000);
          }
          return;
        }

        const data = await response.json();
        
        if (data.shouldShowOffer && data.offerId && data.startedAt && data.expiresAt) {
          // Immediately persist the approved offer so it's not lost
          const pendingOffer = {
            offerId: data.offerId,
            startedAt: data.startedAt,
            expiresAt: data.expiresAt,
            settingsPending: true
          };
          localStorage.setItem(`${storageKey}_pending`, JSON.stringify(pendingOffer));
          
          // Intent approved! Now fetch settings separately (with its own retries)
          fetchAndDisplayOffer(
            { offerId: data.offerId, startedAt: data.startedAt, expiresAt: data.expiresAt },
            5 // More retries for settings since offer is already approved
          );
        }
      } catch (error) {
        console.error("Error checking urgency offer:", error);
        if (retriesLeft > 0) {
          setTimeout(() => checkIntent(retriesLeft - 1), 2000);
        }
      }
    };

    checkIntent(2); // Up to 2 retries for intent check
  }, [businessAccountId, enabled, activeOffer, isDismissed, isRedeemed, isInitialized, visitorId, storageKey]);

  // Process pending messages after initialization
  useEffect(() => {
    if (isInitialized && pendingMessagesRef.current.length > 0 && !activeOffer && !isDismissed && !isRedeemed) {
      const messages = [...pendingMessagesRef.current];
      pendingMessagesRef.current = [];
      // Check all pending messages
      messages.forEach(msg => checkMessageIntent(msg));
    }
  }, [isInitialized, activeOffer, isDismissed, isRedeemed, checkMessageIntent]);

  const redeemOffer = useCallback(async (phoneNumber: string) => {
    if (!activeOffer) throw new Error("No active offer");

    const response = await fetch("/api/urgency-offer/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        offerId: activeOffer.offerId,
        phoneNumber,
      }),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.message || "Failed to redeem offer");
    }

    const data = await response.json();
    setIsRedeemed(true);
    localStorage.setItem(
      storageKey,
      JSON.stringify({ ...activeOffer, isRedeemed: true })
    );
    return data;
  }, [activeOffer, storageKey]);

  const dismissOffer = useCallback(async () => {
    if (!activeOffer) return;

    try {
      await fetch("/api/urgency-offer/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          offerId: activeOffer.offerId,
        }),
      });
    } catch (error) {
      console.error("Error dismissing offer:", error);
    }

    setIsDismissed(true);
    localStorage.setItem(
      storageKey,
      JSON.stringify({ ...activeOffer, isDismissed: true })
    );
  }, [activeOffer, storageKey]);

  const clearOffer = useCallback(() => {
    setActiveOffer(null);
    setIsDismissed(false);
    localStorage.removeItem(storageKey);
  }, [storageKey]);

  // Acknowledge redemption - hide the widget but keep redeemed state persisted
  const acknowledgeRedemption = useCallback(() => {
    setActiveOffer(null);
    setIsRedeemed(true); // Prevent new offers from being triggered in this session
    // Keep isRedeemed=true in localStorage so it persists across sessions
    localStorage.setItem(storageKey, JSON.stringify({ isRedeemed: true }));
  }, [storageKey]);

  return {
    activeOffer,
    isDismissed,
    isRedeemed,
    redeemOffer,
    dismissOffer,
    clearOffer,
    acknowledgeRedemption,
    checkMessageIntent,
  };
}
