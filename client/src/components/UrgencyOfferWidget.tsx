import { useState, useEffect, useCallback } from "react";
import { X, Gift, Clock, Phone, Check, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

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

interface UrgencyOfferWidgetProps {
  settings: UrgencyOfferSettings;
  offerId: string;
  startedAt: string;
  onRedeem: (phoneNumber: string) => Promise<void>;
  onDismiss: () => void;
  onAcknowledgeRedemption: () => void;
  accentColor?: string;
}

export function UrgencyOfferWidget({
  settings,
  offerId,
  startedAt,
  onRedeem,
  onDismiss,
  onAcknowledgeRedemption,
  accentColor = "#8B5CF6",
}: UrgencyOfferWidgetProps) {
  const [timeLeft, setTimeLeft] = useState<number>(0);
  const [isExpired, setIsExpired] = useState(false);
  const [showPhoneInput, setShowPhoneInput] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRedeemed, setIsRedeemed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDismissed, setIsDismissed] = useState(false);

  const countdownMinutes = settings?.countdownDurationMinutes ?? 5;
  const hasValidSettings = !!(settings && settings.discountType && settings.discountValue !== undefined && startedAt);

  const calculateTimeLeft = useCallback(() => {
    if (!startedAt || !hasValidSettings) return -1; // -1 means not initialized
    const startTime = new Date(startedAt).getTime();
    const endTime = startTime + countdownMinutes * 60 * 1000;
    const now = Date.now();
    const remaining = Math.max(0, Math.floor((endTime - now) / 1000));
    return remaining;
  }, [startedAt, countdownMinutes, hasValidSettings]);

  useEffect(() => {
    // Don't run timer until settings are valid
    if (!hasValidSettings) return;

    const updateTimer = () => {
      const remaining = calculateTimeLeft();
      if (remaining >= 0) {
        setTimeLeft(remaining);
        setIsExpired(remaining <= 0);
      }
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [calculateTimeLeft, hasValidSettings]);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const getDiscountText = () => {
    if (settings.discountType === "percentage") {
      return `${settings.discountValue}% OFF`;
    }
    return `$${settings.discountValue} OFF`;
  };

  const handleClaimClick = () => {
    if (settings.requirePhone) {
      setShowPhoneInput(true);
    } else {
      handleSubmit();
    }
  };

  const handleSubmit = async () => {
    if (settings.requirePhone && !phoneNumber.trim()) {
      setError("Please enter your phone number");
      return;
    }
    
    // Validate 10 digit phone number (digits only)
    const digitsOnly = phoneNumber.replace(/\D/g, '');
    if (settings.requirePhone && digitsOnly.length !== 10) {
      setError("Please enter a valid 10-digit mobile number");
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      await onRedeem(phoneNumber);
      setIsRedeemed(true);
    } catch (err: any) {
      setError(err.message || "Failed to redeem offer");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDismiss = () => {
    setIsDismissed(true);
    onDismiss();
  };

  // Close the success screen after redemption - don't call server dismiss
  const handleCloseSuccessScreen = () => {
    setIsDismissed(true);
    onAcknowledgeRedemption();
  };

  // Don't render if settings are not properly loaded
  if (!hasValidSettings) {
    return null;
  }

  if (isRedeemed && !isDismissed) {
    return (
      <div className="fixed bottom-0 left-0 right-0 z-[9999] animate-in slide-in-from-bottom duration-300" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 80px)' }}>
        <div className="bg-gradient-to-r from-green-500 to-emerald-600 text-white p-6 rounded-t-3xl shadow-2xl">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-12 h-12 bg-white/20 rounded-full flex items-center justify-center">
              <Check className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-bold text-lg">Success!</h3>
              <p className="text-white/90 text-sm">{settings.successMessage}</p>
            </div>
          </div>
          <Button
            variant="secondary"
            className="w-full mt-2"
            onClick={handleCloseSuccessScreen}
          >
            Continue Chatting
          </Button>
        </div>
      </div>
    );
  }

  if (isExpired) {
    return null;
  }

  if (isDismissed && settings.showReminderAfterDismiss && timeLeft > 0) {
    return (
      <button
        onClick={() => setIsDismissed(false)}
        className="fixed bottom-4 right-4 z-[9999] flex items-center gap-2 bg-gradient-to-r from-purple-500 to-pink-500 text-white px-4 py-2 rounded-full shadow-lg animate-pulse hover:scale-105 transition-transform"
      >
        <Gift className="w-4 h-4" />
        <span className="text-sm font-medium">{getDiscountText()}</span>
        <span className="text-xs opacity-80">{formatTime(timeLeft)}</span>
        <ChevronUp className="w-4 h-4" />
      </button>
    );
  }

  if (isDismissed) return null;

  return (
    <div className="fixed bottom-0 left-0 right-0 z-[9999] animate-in slide-in-from-bottom duration-300" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 80px)' }}>
      <div
        className="rounded-t-2xl shadow-2xl overflow-hidden"
        style={{
          background: `linear-gradient(135deg, ${accentColor}, ${accentColor}dd)`,
        }}
      >
        <button
          onClick={handleDismiss}
          className="absolute top-3 right-3 text-white/60 hover:text-white transition-colors z-10"
          aria-label="Dismiss offer"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="p-4 text-white">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 bg-white/20 rounded-xl flex items-center justify-center shrink-0">
              <Gift className="w-5 h-5" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-bold text-sm">{settings.headline}</h3>
                <div className="flex items-center gap-1 bg-white/20 rounded-lg px-2 py-1 shrink-0">
                  <Clock className="w-3 h-3" />
                  <span className="font-mono text-xs font-bold">{formatTime(timeLeft)}</span>
                </div>
              </div>
              <p className="text-white/80 text-xs leading-snug mt-0.5">{settings.description}</p>
            </div>
          </div>

          {settings.discountValue > 0 && (
            <div className="flex items-center gap-2 mb-2">
              <div className="bg-white/10 rounded-lg px-2.5 py-1">
                <span className="text-base font-semibold">{getDiscountText()}</span>
              </div>
            </div>
          )}

          {showPhoneInput ? (
            <div className="space-y-2">
              <label className="text-xs text-white/80">
                {settings.phoneInputLabel}
              </label>
              <div className="flex gap-2">
                <div className="flex-1 relative">
                  <Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                  <Input
                    type="tel"
                    placeholder="Mobile Number"
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                    className="pl-9 bg-white text-gray-900 border-0 h-10 text-sm"
                  />
                </div>
              </div>
              {error && (
                <p className="text-red-200 text-xs">{error}</p>
              )}
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setShowPhoneInput(false)}
                  className="flex-1 h-10"
                >
                  Back
                </Button>
                <Button
                  size="sm"
                  onClick={handleSubmit}
                  disabled={isSubmitting}
                  className="flex-1 bg-white text-purple-600 hover:bg-white/90 h-10"
                >
                  {isSubmitting ? "Sending..." : "Get Discount"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={handleDismiss}
                className="flex-1 text-white/80 hover:text-white hover:bg-white/10 h-10 text-sm"
              >
                {settings.dismissButtonText || "Maybe later"}
              </Button>
              <Button
                size="sm"
                onClick={handleClaimClick}
                className="flex-1 bg-white text-purple-600 hover:bg-white/90 font-semibold h-10 text-sm"
              >
                {settings.ctaButtonText || "Unlock Offer"}
              </Button>
            </div>
          )}
        </div>

        <div className="h-1 bg-white/20">
          <div
            className="h-full bg-white/60 transition-all duration-1000"
            style={{
              width: `${(timeLeft / (settings.countdownDurationMinutes * 60)) * 100}%`,
            }}
          />
        </div>
      </div>
    </div>
  );
}

interface UrgencyOfferMiniBadgeProps {
  discountText: string;
  timeLeft: number;
  onClick: () => void;
}

export function UrgencyOfferMiniBadge({
  discountText,
  timeLeft,
  onClick,
}: UrgencyOfferMiniBadgeProps) {
  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  return (
    <button
      onClick={onClick}
      className="flex items-center gap-2 bg-gradient-to-r from-purple-500 to-pink-500 text-white px-3 py-1.5 rounded-full shadow-lg text-sm font-medium hover:scale-105 transition-transform"
    >
      <Gift className="w-3.5 h-3.5" />
      <span>{discountText}</span>
      <span className="opacity-80 text-xs">{formatTime(timeLeft)}</span>
    </button>
  );
}
