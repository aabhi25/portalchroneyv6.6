import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { Loader2, Save, ArrowLeft, Timer, Gift, MessageSquare, Sparkles, ChevronDown, ChevronUp, Phone, Clock, Target } from "lucide-react";
import { Slider } from "@/components/ui/slider";
import { Textarea } from "@/components/ui/textarea";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

interface UrgencyOfferSettings {
  id?: string;
  isEnabled: boolean;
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
  intentThreshold: number;
  minMessagesBeforeTrigger: number;
  maxOffersPerVisitor: number;
  cooldownMinutes: number;
  showReminderAfterDismiss: boolean;
}

const durationOptions = [
  { value: "5", label: "5 min" },
  { value: "10", label: "10 min" },
  { value: "15", label: "15 min" },
  { value: "30", label: "30 min" },
  { value: "60", label: "1 hour" },
];

const discountPresets = [5, 10, 15, 20, 25];

export default function UrgencyOffersSettings() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [textSettingsOpen, setTextSettingsOpen] = useState(false);
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);

  const [form, setForm] = useState<UrgencyOfferSettings>({
    isEnabled: false,
    countdownDurationMinutes: 10,
    discountType: "percentage",
    discountValue: 10,
    headline: "Limited Time Offer!",
    description: "We noticed you're interested! Here's a special discount just for you.",
    ctaButtonText: "Unlock Offer",
    dismissButtonText: "Maybe later",
    successMessage: "Your discount code has been sent to your WhatsApp!",
    phoneInputLabel: "Enter your WhatsApp number",
    phoneInputPlaceholder: "9999-0808-25",
    requirePhone: true,
    intentThreshold: 70,
    minMessagesBeforeTrigger: 3,
    maxOffersPerVisitor: 1,
    cooldownMinutes: 30,
    showReminderAfterDismiss: true,
  });

  const { data: settings, isLoading } = useQuery<UrgencyOfferSettings>({
    queryKey: ["/api/urgency-offer-settings"],
  });

  useEffect(() => {
    if (settings) {
      setForm(settings);
    }
  }, [settings]);

  const updateMutation = useMutation({
    mutationFn: async (data: Partial<UrgencyOfferSettings>) => {
      return await apiRequest("PUT", "/api/urgency-offer-settings", data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/urgency-offer-settings"] });
      toast({ title: "Settings saved", description: "Your urgency offer settings have been updated" });
    },
    onError: (error: any) => {
      toast({ title: "Error", description: error.message || "Failed to save settings", variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-background to-muted/20">
      <div className="container mx-auto py-8 px-4 max-w-3xl">
        <Button variant="ghost" size="sm" onClick={() => setLocation("/admin/smart-discounts")} className="mb-6 -ml-2 text-muted-foreground hover:text-foreground">
          <ArrowLeft className="w-4 h-4 mr-2" />
          Back to Smart Discounts
        </Button>

        {/* Header */}
        <div className="mb-8">
          <div className="flex items-center gap-4 mb-4">
            <div className="p-3 rounded-2xl bg-gradient-to-br from-purple-500 to-pink-500 shadow-lg shadow-purple-500/20">
              <Timer className="w-6 h-6 text-white" />
            </div>
            <div className="flex-1">
              <h1 className="text-2xl font-bold tracking-tight">AI Urgency Offers</h1>
              <p className="text-muted-foreground">Show time-sensitive discounts when visitors show buying intent</p>
            </div>
          </div>
        </div>

        {/* Master Enable Card */}
        <Card className="mb-6 border-2 border-dashed border-muted-foreground/20">
          <CardContent className="p-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-4">
                <div className={`p-2.5 rounded-xl transition-colors ${form.isEnabled ? 'bg-green-100 dark:bg-green-900/30' : 'bg-muted'}`}>
                  <Sparkles className={`w-5 h-5 transition-colors ${form.isEnabled ? 'text-green-600 dark:text-green-400' : 'text-muted-foreground'}`} />
                </div>
                <div>
                  <h3 className="font-semibold">Enable Urgency Offers</h3>
                  <p className="text-sm text-muted-foreground">
                    {form.isEnabled ? 'Active - AI is detecting purchase intent' : 'Disabled - Turn on to start'}
                  </p>
                </div>
              </div>
              <Switch
                checked={form.isEnabled}
                onCheckedChange={(checked) => {
                  setForm({ ...form, isEnabled: checked });
                  updateMutation.mutate({ isEnabled: checked });
                }}
              />
            </div>
          </CardContent>
        </Card>

        {form.isEnabled && (
          <div className="space-y-6">
            {/* Discount Settings */}
            <Card>
              <CardHeader className="pb-4">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-amber-100 dark:bg-amber-900/30">
                    <Gift className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  </div>
                  <div>
                    <CardTitle className="text-lg">Discount Details</CardTitle>
                    <CardDescription>Set your offer amount and timer</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-6">
                {/* Timer and Type Row */}
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label className="text-sm font-medium">Timer Duration</Label>
                    <div className="flex gap-1.5 flex-wrap">
                      {durationOptions.map((opt) => (
                        <button
                          key={opt.value}
                          onClick={() => setForm({ ...form, countdownDurationMinutes: parseInt(opt.value) })}
                          className={`py-2 px-3 text-sm rounded-lg border transition-all ${
                            form.countdownDurationMinutes === parseInt(opt.value)
                              ? 'bg-primary text-primary-foreground border-primary'
                              : 'bg-background hover:bg-muted border-input'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label className="text-sm font-medium">Discount Type</Label>
                    <Select
                      value={form.discountType}
                      onValueChange={(value) => setForm({ ...form, discountType: value })}
                    >
                      <SelectTrigger className="h-10">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="percentage">Percentage (%)</SelectItem>
                        <SelectItem value="fixed">Fixed Amount</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Discount Value */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <Label className="text-sm font-medium">Discount Value</Label>
                    <span className="text-2xl font-bold text-primary">
                      {form.discountValue}{form.discountType === 'percentage' ? '%' : ''}
                    </span>
                  </div>
                  
                  {/* Quick Presets */}
                  {form.discountType === 'percentage' && (
                    <div className="flex gap-2">
                      {discountPresets.map((preset) => (
                        <button
                          key={preset}
                          onClick={() => setForm({ ...form, discountValue: preset })}
                          className={`flex-1 py-1.5 text-sm rounded-md border transition-all ${
                            form.discountValue === preset
                              ? 'bg-primary/10 border-primary text-primary'
                              : 'bg-background hover:bg-muted border-input text-muted-foreground'
                          }`}
                        >
                          {preset}%
                        </button>
                      ))}
                    </div>
                  )}
                  
                  <Slider
                    value={[form.discountValue]}
                    onValueChange={([value]) => setForm({ ...form, discountValue: value })}
                    min={0}
                    max={form.discountType === 'percentage' ? 50 : 100}
                    step={5}
                    className="py-2"
                  />
                  {form.discountValue === 0 && (
                    <p className="text-xs text-muted-foreground bg-muted/50 rounded-md p-2">
                      Set to 0 to show urgency without a specific discount amount
                    </p>
                  )}
                </div>

                {/* Phone Capture Toggle */}
                <div className="flex items-center justify-between p-4 rounded-lg bg-muted/50">
                  <div className="flex items-center gap-3">
                    <Phone className="w-4 h-4 text-muted-foreground" />
                    <div>
                      <Label className="text-sm font-medium">Collect WhatsApp Number</Label>
                      <p className="text-xs text-muted-foreground">Require phone to claim offer</p>
                    </div>
                  </div>
                  <Switch
                    checked={form.requirePhone}
                    onCheckedChange={(checked) => setForm({ ...form, requirePhone: checked })}
                  />
                </div>
              </CardContent>
            </Card>

            {/* Customize Text - Collapsible */}
            <Collapsible open={textSettingsOpen} onOpenChange={setTextSettingsOpen}>
              <Card>
                <CollapsibleTrigger asChild>
                  <CardHeader className="cursor-pointer hover:bg-muted/50 transition-colors rounded-t-lg">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="p-2 rounded-lg bg-blue-100 dark:bg-blue-900/30">
                          <MessageSquare className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        </div>
                        <div>
                          <CardTitle className="text-lg">Customize Text</CardTitle>
                          <CardDescription>Headlines, buttons, and messages</CardDescription>
                        </div>
                      </div>
                      {textSettingsOpen ? (
                        <ChevronUp className="w-5 h-5 text-muted-foreground" />
                      ) : (
                        <ChevronDown className="w-5 h-5 text-muted-foreground" />
                      )}
                    </div>
                  </CardHeader>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <CardContent className="space-y-4 pt-0">
                    <div className="space-y-2">
                      <Label className="text-sm">Headline</Label>
                      <Input
                        value={form.headline}
                        onChange={(e) => setForm({ ...form, headline: e.target.value })}
                        placeholder="Limited Time Offer!"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label className="text-sm">Description</Label>
                      <Textarea
                        value={form.description}
                        onChange={(e) => setForm({ ...form, description: e.target.value })}
                        placeholder="We noticed you're interested..."
                        rows={2}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label className="text-sm">Button Text</Label>
                        <Input
                          value={form.ctaButtonText}
                          onChange={(e) => setForm({ ...form, ctaButtonText: e.target.value })}
                          placeholder="Unlock Offer"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label className="text-sm">Dismiss Text</Label>
                        <Input
                          value={form.dismissButtonText}
                          onChange={(e) => setForm({ ...form, dismissButtonText: e.target.value })}
                          placeholder="Maybe later"
                        />
                      </div>
                    </div>
                    {form.requirePhone && (
                      <>
                        <div className="grid grid-cols-2 gap-4">
                          <div className="space-y-2">
                            <Label className="text-sm">Phone Input Label</Label>
                            <Input
                              value={form.phoneInputLabel}
                              onChange={(e) => setForm({ ...form, phoneInputLabel: e.target.value })}
                              placeholder="Enter your WhatsApp number"
                            />
                          </div>
                          <div className="space-y-2">
                            <Label className="text-sm">Placeholder Text</Label>
                            <Input
                              value={form.phoneInputPlaceholder}
                              onChange={(e) => setForm({ ...form, phoneInputPlaceholder: e.target.value })}
                              placeholder="9999-0808-25"
                            />
                          </div>
                        </div>
                        <div className="space-y-2">
                          <Label className="text-sm">Success Message</Label>
                          <Textarea
                            value={form.successMessage}
                            onChange={(e) => setForm({ ...form, successMessage: e.target.value })}
                            placeholder="Your discount code has been sent!"
                            rows={2}
                          />
                        </div>
                      </>
                    )}
                  </CardContent>
                </CollapsibleContent>
              </Card>
            </Collapsible>

            {/* AI & Timing Settings - Collapsible */}
            <Collapsible open={aiSettingsOpen} onOpenChange={setAiSettingsOpen}>
              <Card>
                <CollapsibleTrigger asChild>
                  <CardHeader className="cursor-pointer hover:bg-muted/50 transition-colors rounded-t-lg">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="p-2 rounded-lg bg-purple-100 dark:bg-purple-900/30">
                          <Target className="w-4 h-4 text-purple-600 dark:text-purple-400" />
                        </div>
                        <div>
                          <CardTitle className="text-lg">AI Detection Settings</CardTitle>
                          <CardDescription>Control when and how often offers appear</CardDescription>
                        </div>
                      </div>
                      {aiSettingsOpen ? (
                        <ChevronUp className="w-5 h-5 text-muted-foreground" />
                      ) : (
                        <ChevronDown className="w-5 h-5 text-muted-foreground" />
                      )}
                    </div>
                  </CardHeader>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <CardContent className="space-y-6 pt-0">
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <Label className="text-sm font-medium">Intent Confidence</Label>
                        <span className="text-sm font-mono bg-muted px-2 py-0.5 rounded">{form.intentThreshold}%</span>
                      </div>
                      <Slider
                        value={[form.intentThreshold]}
                        onValueChange={([value]) => setForm({ ...form, intentThreshold: value })}
                        min={50}
                        max={95}
                        step={5}
                      />
                      <p className="text-xs text-muted-foreground">
                        Higher = more certain the visitor wants to buy before showing offer
                      </p>
                    </div>

                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <Label className="text-sm font-medium">Minimum Messages</Label>
                        <span className="text-sm font-mono bg-muted px-2 py-0.5 rounded">{form.minMessagesBeforeTrigger}</span>
                      </div>
                      <Slider
                        value={[form.minMessagesBeforeTrigger]}
                        onValueChange={([value]) => setForm({ ...form, minMessagesBeforeTrigger: value })}
                        min={1}
                        max={10}
                        step={1}
                      />
                      <p className="text-xs text-muted-foreground">
                        Wait for this many messages before analyzing intent
                      </p>
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label className="text-sm">Cooldown Period</Label>
                        <div className="flex items-center gap-2">
                          <Input
                            type="number"
                            min={1}
                            max={1440}
                            value={form.cooldownMinutes}
                            onChange={(e) => setForm({ ...form, cooldownMinutes: parseInt(e.target.value) || 30 })}
                            className="w-20"
                          />
                          <span className="text-sm text-muted-foreground">minutes</span>
                        </div>
                      </div>
                      <div className="space-y-2">
                        <Label className="text-sm">Max Offers Per Visitor</Label>
                        <Select
                          value={String(form.maxOffersPerVisitor)}
                          onValueChange={(value) => setForm({ ...form, maxOffersPerVisitor: parseInt(value) })}
                        >
                          <SelectTrigger className="h-10">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="1">1 offer</SelectItem>
                            <SelectItem value="2">2 offers</SelectItem>
                            <SelectItem value="3">3 offers</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    <div className="flex items-center justify-between p-3 rounded-lg border">
                      <div>
                        <Label className="text-sm font-medium">Show Reminder Badge</Label>
                        <p className="text-xs text-muted-foreground">If dismissed, show subtle reminder</p>
                      </div>
                      <Switch
                        checked={form.showReminderAfterDismiss}
                        onCheckedChange={(checked) => setForm({ ...form, showReminderAfterDismiss: checked })}
                      />
                    </div>
                  </CardContent>
                </CollapsibleContent>
              </Card>
            </Collapsible>

            {/* Save Button */}
            <div className="sticky bottom-4 pt-4">
              <Button
                onClick={() => updateMutation.mutate(form)}
                disabled={updateMutation.isPending}
                size="lg"
                className="w-full shadow-lg"
              >
                {updateMutation.isPending ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Save className="w-4 h-4 mr-2" />
                )}
                Save Settings
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
