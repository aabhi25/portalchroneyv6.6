import { useState, useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar as CalendarComponent } from "@/components/ui/calendar";
import { useToast } from "@/hooks/use-toast";
import { Users, MessageSquare, TrendingUp, Building2, Phone, Mail, Download, Search, X, Calendar, ChevronLeft, ChevronRight, Loader2, BarChart3, Contact, User, Bot, MapPin, ImageIcon } from "lucide-react";
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import 'highlight.js/styles/github-dark.css';
import { format, subDays, startOfDay, endOfDay, startOfMonth, endOfMonth, subMonths } from "date-fns";
import * as XLSX from "xlsx";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";

type DatePreset = 'all' | 'today' | 'yesterday' | 'last7' | 'currentMonth' | 'lastMonth' | 'custom';

interface GroupAssignment {
  groupId: string;
  groupName: string;
  canViewConversations: boolean;
  canViewLeads: boolean;
  canViewAnalytics: boolean;
  canExportData: boolean;
}

interface AccountInfo {
  businessAccountId: string;
  businessName: string;
}

interface ConversationItem {
  id: string;
  userId: string;
  title: string | null;
  visitorCity: string | null;
  businessAccountId: string;
  businessAccountName: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

interface MessageItem {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  createdAt: string;
  imageUrl?: string | null;
}

interface LeadItem {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  businessAccountId: string;
  businessAccountName: string;
  createdAt: string;
}

interface AnalyticsData {
  groupId: string;
  totals: {
    leads: number;
    conversations: number;
    visitors: number;
    products: number;
    faqs: number;
  };
  accountBreakdown: {
    businessAccountId: string;
    businessName: string;
    leads: number;
    conversations: number;
    visitors: number;
    products: number;
    faqs: number;
  }[];
  canExportData: boolean;
}

export default function GroupAdminDashboard() {
  const { toast } = useToast();
  const [location, setLocation] = useLocation();
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [conversationsPage, setConversationsPage] = useState(1);
  const [leadsPage, setLeadsPage] = useState(1);
  const ITEMS_PER_PAGE = 20;

  const [leadsSearch, setLeadsSearch] = useState("");
  const [leadsDatePreset, setLeadsDatePreset] = useState<DatePreset>("all");
  const [leadsFromDate, setLeadsFromDate] = useState<Date | undefined>(undefined);
  const [leadsToDate, setLeadsToDate] = useState<Date | undefined>(undefined);
  const [leadsAccountFilter, setLeadsAccountFilter] = useState<string>("all");
  const [isExportingLeads, setIsExportingLeads] = useState(false);

  const [convoSearch, setConvoSearch] = useState("");
  const [convoDatePreset, setConvoDatePreset] = useState<DatePreset>("all");
  const [convoFromDate, setConvoFromDate] = useState<Date | undefined>(undefined);
  const [convoToDate, setConvoToDate] = useState<Date | undefined>(undefined);
  const [convoAccountFilter, setConvoAccountFilter] = useState<string>("all");
  const [isExportingConvo, setIsExportingConvo] = useState(false);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);

  const [analyticsDatePreset, setAnalyticsDatePreset] = useState<DatePreset>("today");
  const [analyticsFromDate, setAnalyticsFromDate] = useState<Date | undefined>(undefined);
  const [analyticsToDate, setAnalyticsToDate] = useState<Date | undefined>(undefined);

  const prevLeadsFiltersRef = useRef({ leadsSearch, leadsDatePreset, leadsFromDate, leadsToDate, leadsAccountFilter });
  const prevConvoFiltersRef = useRef({ convoSearch, convoDatePreset, convoFromDate, convoToDate, convoAccountFilter });

  const getActiveTabFromRoute = () => {
    if (location.includes("/leads")) return "leads";
    if (location.includes("/conversations")) return "conversations";
    if (location.includes("/analytics")) return "analytics";
    return "leads";
  };
  const activeTab = getActiveTabFromRoute();

  const handleTabChange = (tab: string) => {
    if (tab === "leads") setLocation("/group-admin/leads");
    else if (tab === "conversations") setLocation("/group-admin/conversations");
    else if (tab === "analytics") setLocation("/group-admin/analytics");
  };

  const { data: groupsData, isLoading: loadingGroups } = useQuery<{ groups: GroupAssignment[] }>({
    queryKey: ["/api/group-admin/groups"],
  });

  const groups = groupsData?.groups || [];

  useEffect(() => {
    if (!selectedGroupId && groups.length > 0) {
      setSelectedGroupId(groups[0].groupId);
    }
  }, [groups, selectedGroupId]);

  const selectedGroup = groups.find(g => g.groupId === selectedGroupId);

  const getDateRange = (preset: DatePreset, fromDate?: Date, toDate?: Date) => {
    const today = startOfDay(new Date());
    switch (preset) {
      case 'today': return { from: today, to: endOfDay(today) };
      case 'yesterday': const yesterday = subDays(today, 1); return { from: yesterday, to: endOfDay(yesterday) };
      case 'last7': return { from: subDays(today, 7), to: endOfDay(today) };
      case 'currentMonth': return { from: startOfMonth(today), to: endOfDay(today) };
      case 'lastMonth': const lastMonth = subMonths(today, 1); return { from: startOfMonth(lastMonth), to: endOfMonth(lastMonth) };
      case 'custom': return { from: fromDate ? startOfDay(fromDate) : undefined, to: toDate ? endOfDay(toDate) : undefined };
      default: return { from: undefined, to: undefined };
    }
  };

  const downloadAnalyticsPDF = () => {
    if (!analyticsData) return;
    
    const doc = new jsPDF();
    const { from, to } = getDateRange(analyticsDatePreset, analyticsFromDate, analyticsToDate);
    const dateRangeText = from && to 
      ? `${format(from, "MMMM d, yyyy")} to ${format(to, "MMMM d, yyyy")}`
      : "All time";
    
    doc.setFontSize(20);
    doc.setTextColor(88, 28, 135);
    doc.text("Analytics Report", 14, 20);
    
    doc.setFontSize(11);
    doc.setTextColor(100);
    doc.text(`Date Range: ${dateRangeText}`, 14, 30);
    doc.text(`Generated: ${format(new Date(), "MMMM d, yyyy 'at' h:mm a")}`, 14, 37);
    
    doc.setFontSize(14);
    doc.setTextColor(0);
    doc.text("Summary", 14, 50);
    
    const totalLeads = analyticsData.totals?.leads || 0;
    const totalConversations = analyticsData.totals?.conversations || 0;
    const conversionRate = totalConversations > 0 
      ? ((totalLeads / totalConversations) * 100).toFixed(1) 
      : '0.0';
    
    doc.setFontSize(11);
    doc.text(`Total Leads: ${totalLeads.toLocaleString()}`, 14, 60);
    doc.text(`Total Conversations: ${totalConversations.toLocaleString()}`, 14, 67);
    doc.text(`Conversion Rate: ${conversionRate}%`, 14, 74);
    
    doc.setFontSize(14);
    doc.text("Account Breakdown", 14, 90);
    
    const tableData = (analyticsData.accountBreakdown || []).map(account => {
      const leads = account.leads || 0;
      const conversations = account.conversations || 0;
      const conversion = conversations > 0 
        ? ((leads / conversations) * 100).toFixed(1) + '%'
        : '0.0%';
      return [
        account.businessName || "Unknown",
        leads.toString(),
        conversations.toString(),
        conversion
      ];
    });
    
    autoTable(doc, {
      startY: 95,
      head: [['Account', 'Leads', 'Conversations', 'Conversion']],
      body: tableData,
      headStyles: { fillColor: [88, 28, 135] },
      alternateRowStyles: { fillColor: [248, 250, 252] },
    });
    
    doc.save(`analytics-report-${format(new Date(), "yyyy-MM-dd")}.pdf`);
  };

  const leadsQueryParams = useMemo(() => {
    const params = new URLSearchParams();
    const { from, to } = getDateRange(leadsDatePreset, leadsFromDate, leadsToDate);
    if (from) params.append('fromDate', from.toISOString());
    if (to) params.append('toDate', to.toISOString());
    if (leadsSearch.trim()) params.append('search', leadsSearch.trim());
    if (leadsAccountFilter && leadsAccountFilter !== 'all') params.append('accountId', leadsAccountFilter);
    params.append('page', leadsPage.toString());
    params.append('limit', ITEMS_PER_PAGE.toString());
    return params.toString();
  }, [leadsDatePreset, leadsFromDate, leadsToDate, leadsSearch, leadsAccountFilter, leadsPage]);

  const convoQueryParams = useMemo(() => {
    const params = new URLSearchParams();
    const { from, to } = getDateRange(convoDatePreset, convoFromDate, convoToDate);
    if (from) params.append('fromDate', from.toISOString());
    if (to) params.append('toDate', to.toISOString());
    if (convoSearch.trim()) params.append('search', convoSearch.trim());
    if (convoAccountFilter && convoAccountFilter !== 'all') params.append('accountId', convoAccountFilter);
    params.append('page', conversationsPage.toString());
    params.append('limit', ITEMS_PER_PAGE.toString());
    return params.toString();
  }, [convoDatePreset, convoFromDate, convoToDate, convoSearch, convoAccountFilter, conversationsPage]);

  useEffect(() => {
    const prev = prevLeadsFiltersRef.current;
    if (prev.leadsSearch !== leadsSearch || prev.leadsDatePreset !== leadsDatePreset || 
        prev.leadsFromDate !== leadsFromDate || prev.leadsToDate !== leadsToDate || 
        prev.leadsAccountFilter !== leadsAccountFilter) {
      setLeadsPage(1);
      prevLeadsFiltersRef.current = { leadsSearch, leadsDatePreset, leadsFromDate, leadsToDate, leadsAccountFilter };
    }
  }, [leadsSearch, leadsDatePreset, leadsFromDate, leadsToDate, leadsAccountFilter]);

  useEffect(() => {
    const prev = prevConvoFiltersRef.current;
    if (prev.convoSearch !== convoSearch || prev.convoDatePreset !== convoDatePreset || 
        prev.convoFromDate !== convoFromDate || prev.convoToDate !== convoToDate || 
        prev.convoAccountFilter !== convoAccountFilter) {
      setConversationsPage(1);
      prevConvoFiltersRef.current = { convoSearch, convoDatePreset, convoFromDate, convoToDate, convoAccountFilter };
    }
  }, [convoSearch, convoDatePreset, convoFromDate, convoToDate, convoAccountFilter]);

  const analyticsQueryParams = useMemo(() => {
    const params = new URLSearchParams();
    const { from, to } = getDateRange(analyticsDatePreset, analyticsFromDate, analyticsToDate);
    if (from) params.append('dateFrom', from.toISOString());
    if (to) params.append('dateTo', to.toISOString());
    return params.toString();
  }, [analyticsDatePreset, analyticsFromDate, analyticsToDate]);

  const { data: analyticsData, isLoading: loadingAnalytics } = useQuery<AnalyticsData>({
    queryKey: ["/api/group-admin/groups", selectedGroupId, "analytics", analyticsQueryParams],
    queryFn: async () => {
      const url = analyticsQueryParams 
        ? `/api/group-admin/groups/${selectedGroupId}/analytics?${analyticsQueryParams}`
        : `/api/group-admin/groups/${selectedGroupId}/analytics`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch analytics");
      return res.json();
    },
    enabled: !!selectedGroupId && selectedGroup?.canViewAnalytics,
  });

  const { data: conversationsData, isLoading: loadingConversations } = useQuery<{
    conversations: ConversationItem[];
    total: number;
    hasMore: boolean;
  }>({
    queryKey: ["/api/group-admin/groups", selectedGroupId, "conversations", convoQueryParams],
    queryFn: async () => {
      const res = await fetch(`/api/group-admin/groups/${selectedGroupId}/conversations?${convoQueryParams}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch conversations");
      return res.json();
    },
    enabled: !!selectedGroupId && selectedGroup?.canViewConversations,
  });

  const { data: messagesData = [], isLoading: loadingMessages } = useQuery<MessageItem[]>({
    queryKey: ["/api/group-admin/groups", selectedGroupId, "conversations", selectedConversationId, "messages"],
    queryFn: async () => {
      const res = await fetch(`/api/group-admin/groups/${selectedGroupId}/conversations/${selectedConversationId}/messages`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch messages");
      return res.json();
    },
    enabled: !!selectedGroupId && !!selectedConversationId && selectedGroup?.canViewConversations,
  });

  const { data: leadsData, isLoading: loadingLeads } = useQuery<{
    leads: LeadItem[];
    total: number;
    hasMore: boolean;
  }>({
    queryKey: ["/api/group-admin/groups", selectedGroupId, "leads", leadsQueryParams],
    queryFn: async () => {
      const res = await fetch(`/api/group-admin/groups/${selectedGroupId}/leads?${leadsQueryParams}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch leads");
      return res.json();
    },
    enabled: !!selectedGroupId && selectedGroup?.canViewLeads,
  });

  const accountsForFilter = useMemo(() => {
    return analyticsData?.accountBreakdown?.map(a => ({ businessAccountId: a.businessAccountId, businessName: a.businessName })) || [];
  }, [analyticsData]);

  const exportLeadsToExcel = async () => {
    if (!selectedGroupId || !selectedGroup?.canExportData) return;
    setIsExportingLeads(true);
    try {
      const params = new URLSearchParams();
      const { from, to } = getDateRange(leadsDatePreset, leadsFromDate, leadsToDate);
      if (from) params.append('fromDate', from.toISOString());
      if (to) params.append('toDate', to.toISOString());
      if (leadsSearch.trim()) params.append('search', leadsSearch.trim());
      if (leadsAccountFilter && leadsAccountFilter !== 'all') params.append('accountId', leadsAccountFilter);
      params.append('export', 'true');

      const res = await fetch(`/api/group-admin/groups/${selectedGroupId}/leads?${params.toString()}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to export leads");
      const data = await res.json();
      const allLeads = data.leads || [];
      if (allLeads.length === 0) {
        toast({ title: "No leads to export", description: "No leads match the current filters.", variant: "destructive" });
        return;
      }

      const worksheetData = allLeads.map((lead: LeadItem) => ({
        Name: lead.name || "-",
        Email: lead.email || "-",
        Phone: lead.phone || "-",
        Account: lead.businessAccountName || "-",
        "Created At": lead.createdAt ? format(new Date(lead.createdAt), "yyyy-MM-dd HH:mm:ss") : "-",
      }));

      const worksheet = XLSX.utils.json_to_sheet(worksheetData);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "Leads");
      worksheet["!cols"] = [{ wch: 20 }, { wch: 30 }, { wch: 15 }, { wch: 25 }, { wch: 20 }];
      XLSX.writeFile(workbook, `group-leads-${format(new Date(), "yyyy-MM-dd")}.xlsx`);
      toast({ title: "Export successful", description: `Exported ${allLeads.length} leads to Excel.` });
    } catch (error: any) {
      toast({ title: "Export failed", description: error.message, variant: "destructive" });
    } finally {
      setIsExportingLeads(false);
    }
  };

  const exportConversationsToExcel = async () => {
    if (!selectedGroupId || !selectedGroup?.canExportData) return;
    setIsExportingConvo(true);
    try {
      const params = new URLSearchParams();
      const { from, to } = getDateRange(convoDatePreset, convoFromDate, convoToDate);
      if (from) params.append('fromDate', from.toISOString());
      if (to) params.append('toDate', to.toISOString());
      if (convoSearch.trim()) params.append('search', convoSearch.trim());
      if (convoAccountFilter && convoAccountFilter !== 'all') params.append('accountId', convoAccountFilter);
      params.append('export', 'true');

      const res = await fetch(`/api/group-admin/groups/${selectedGroupId}/conversations?${params.toString()}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to export conversations");
      const data = await res.json();
      const allConversations = data.conversations || [];
      if (allConversations.length === 0) {
        toast({ title: "No conversations to export", description: "No conversations match the current filters.", variant: "destructive" });
        return;
      }

      const worksheetData = allConversations.map((conv: ConversationItem) => ({
        "Conversation ID": conv.id,
        "User ID": conv.userId,
        Account: conv.businessAccountName || "-",
        "Created At": conv.createdAt ? format(new Date(conv.createdAt), "yyyy-MM-dd HH:mm:ss") : "-",
        "Updated At": conv.updatedAt ? format(new Date(conv.updatedAt), "yyyy-MM-dd HH:mm:ss") : "-",
      }));

      const worksheet = XLSX.utils.json_to_sheet(worksheetData);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "Conversations");
      worksheet["!cols"] = [{ wch: 40 }, { wch: 40 }, { wch: 25 }, { wch: 20 }, { wch: 20 }];
      XLSX.writeFile(workbook, `group-conversations-${format(new Date(), "yyyy-MM-dd")}.xlsx`);
      toast({ title: "Export successful", description: `Exported ${allConversations.length} conversations to Excel.` });
    } catch (error: any) {
      toast({ title: "Export failed", description: error.message, variant: "destructive" });
    } finally {
      setIsExportingConvo(false);
    }
  };

  if (loadingGroups) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="w-8 h-8 border-4 border-purple-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <div className="p-6">
        <header className="flex items-center gap-4 mb-6">
          <SidebarTrigger className="lg:hidden" />
          <h1 className="text-2xl font-bold">Group Admin Dashboard</h1>
        </header>
        <Card>
          <CardContent className="py-12 text-center">
            <Building2 className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
            <h2 className="text-lg font-semibold mb-2">No Groups Assigned</h2>
            <p className="text-muted-foreground">You don't have admin access to any account groups yet.</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const leadsTotalPages = Math.ceil((leadsData?.total || 0) / ITEMS_PER_PAGE);
  const convoTotalPages = Math.ceil((conversationsData?.total || 0) / ITEMS_PER_PAGE);

  const selectedConversation = conversationsData?.conversations?.find(c => c.id === selectedConversationId);

  const formatConvoDate = (dateString: string) => {
    const date = new Date(dateString);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    
    if (date.toDateString() === today.toDateString()) {
      return `Today at ${format(date, 'h:mm a')}`;
    } else if (date.toDateString() === yesterday.toDateString()) {
      return `Yesterday at ${format(date, 'h:mm a')}`;
    } else {
      return format(date, 'MMM d, yyyy h:mm a');
    }
  };

  const formatMsgTime = (dateString: string) => {
    const date = new Date(dateString);
    return format(date, 'MMM d, h:mm a');
  };

  const DateFilterSelect = ({ value, onChange, fromDate, toDate, setFromDate, setToDate }: {
    value: DatePreset;
    onChange: (v: DatePreset) => void;
    fromDate?: Date;
    toDate?: Date;
    setFromDate: (d?: Date) => void;
    setToDate: (d?: Date) => void;
  }) => (
    <div className="flex items-center gap-2">
      <Select value={value} onValueChange={(v) => onChange(v as DatePreset)}>
        <SelectTrigger className="w-[150px]">
          <Calendar className="w-4 h-4 mr-2" />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="today">Today</SelectItem>
          <SelectItem value="yesterday">Yesterday</SelectItem>
          <SelectItem value="last7">Last 7 Days</SelectItem>
          <SelectItem value="currentMonth">Current Month</SelectItem>
          <SelectItem value="lastMonth">Last Month</SelectItem>
          <SelectItem value="custom">Custom Range</SelectItem>
          <SelectItem value="all">Lifetime</SelectItem>
        </SelectContent>
      </Select>
      {value === 'custom' && (
        <div className="flex gap-2">
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm">
                {fromDate ? format(fromDate, "MMM d") : "From"}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <CalendarComponent mode="single" selected={fromDate} onSelect={setFromDate} />
            </PopoverContent>
          </Popover>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm">
                {toDate ? format(toDate, "MMM d") : "To"}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <CalendarComponent mode="single" selected={toDate} onSelect={setToDate} />
            </PopoverContent>
          </Popover>
        </div>
      )}
    </div>
  );

  const AccountFilterSelect = ({ value, onChange, accounts }: {
    value: string;
    onChange: (v: string) => void;
    accounts: { businessAccountId: string; businessName: string }[];
  }) => (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-[180px]">
        <Building2 className="w-4 h-4 mr-2" />
        <SelectValue placeholder="All Accounts" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All Accounts</SelectItem>
        {accounts.map(a => (
          <SelectItem key={a.businessAccountId} value={a.businessAccountId}>{a.businessName}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <div className="p-6 space-y-4">
      {groups.length > 1 && (
        <header className="flex items-center justify-end">
          <div className="flex items-center gap-4">
            <SidebarTrigger className="lg:hidden" />
            <Select value={selectedGroupId || ""} onValueChange={setSelectedGroupId}>
              <SelectTrigger className="w-[250px]">
                <SelectValue placeholder="Select a group" />
              </SelectTrigger>
              <SelectContent>
                {groups.map(group => (
                  <SelectItem key={group.groupId} value={group.groupId}>{group.groupName}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </header>
      )}

      <Tabs value={activeTab} onValueChange={handleTabChange}>

        <TabsContent value="leads" className="mt-0 flex-1 flex flex-col">
          {!selectedGroup?.canViewLeads ? (
            <Card>
              <CardContent className="py-12 text-center">
                <Contact className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                <h2 className="text-lg font-semibold mb-2">No Permission</h2>
                <p className="text-muted-foreground">You don't have permission to view leads for this group.</p>
              </CardContent>
            </Card>
          ) : (
            <div className="flex flex-col h-[calc(100vh-48px)] bg-white rounded-lg border">
              <div className="flex items-center justify-between p-6 border-b">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-gradient-to-br from-purple-500 to-blue-600 rounded-lg flex items-center justify-center">
                    <Contact className="w-5 h-5 text-white" />
                  </div>
                  <div>
                    <h1 className="text-xl font-bold text-gray-900">Leads Management</h1>
                    <p className="text-sm text-gray-500">View and export captured leads from conversations</p>
                  </div>
                </div>
                {selectedGroup?.canExportData && (
                  <Button onClick={exportLeadsToExcel} disabled={isExportingLeads} className="bg-gradient-to-r from-green-500 to-emerald-600 hover:from-green-600 hover:to-emerald-700">
                    {isExportingLeads ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Download className="w-4 h-4 mr-2" />}
                    Export All ({leadsData?.total || 0})
                  </Button>
                )}
              </div>

              <div className="p-4 border-b bg-gray-50">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="relative flex-1 max-w-md">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                    <Input
                      placeholder="Search leads by name, email, phone, or message..."
                      value={leadsSearch}
                      onChange={(e) => setLeadsSearch(e.target.value)}
                      className="pl-10 bg-white"
                    />
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {([
                      { key: 'today', label: 'Today' },
                      { key: 'yesterday', label: 'Yesterday' },
                      { key: 'last7', label: 'Last 7 Days' },
                      { key: 'currentMonth', label: 'Current Month' },
                      { key: 'lastMonth', label: 'Last Month' },
                      { key: 'custom', label: 'Custom Range' },
                      { key: 'all', label: 'Lifetime' },
                    ] as { key: DatePreset; label: string }[]).map(({ key, label }) => (
                      <button
                        key={key}
                        onClick={() => setLeadsDatePreset(key)}
                        className={`px-4 py-2 text-sm font-medium rounded-lg transition-all ${
                          leadsDatePreset === key
                            ? 'bg-purple-600 text-white'
                            : 'bg-white text-gray-700 border border-gray-200 hover:border-gray-300'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {leadsDatePreset === 'custom' && (
                    <div className="flex items-center gap-2 mt-2">
                      <Popover>
                        <PopoverTrigger asChild>
                          <Button variant="outline" size="sm" className="w-[130px]">
                            <Calendar className="w-4 h-4 mr-2" />
                            {leadsFromDate ? format(leadsFromDate, "MMM d, yyyy") : "From"}
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="w-auto p-0" align="start">
                          <CalendarComponent mode="single" selected={leadsFromDate} onSelect={setLeadsFromDate} />
                        </PopoverContent>
                      </Popover>
                      <span className="text-gray-500">to</span>
                      <Popover>
                        <PopoverTrigger asChild>
                          <Button variant="outline" size="sm" className="w-[130px]">
                            <Calendar className="w-4 h-4 mr-2" />
                            {leadsToDate ? format(leadsToDate, "MMM d, yyyy") : "To"}
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="w-auto p-0" align="start">
                          <CalendarComponent mode="single" selected={leadsToDate} onSelect={setLeadsToDate} />
                        </PopoverContent>
                      </Popover>
                    </div>
                  )}
                  <AccountFilterSelect value={leadsAccountFilter} onChange={setLeadsAccountFilter} accounts={accountsForFilter} />
                </div>
              </div>

              <div className="flex-1 overflow-auto">
                {loadingLeads ? (
                  <div className="flex justify-center py-12">
                    <div className="w-8 h-8 border-2 border-purple-600 border-t-transparent rounded-full animate-spin" />
                  </div>
                ) : (
                  <Table>
                    <TableHeader className="sticky top-0 bg-gray-50">
                      <TableRow>
                        <TableHead className="w-[180px]">
                          <span className="flex items-center gap-1"><User className="w-4 h-4" /> Name</span>
                        </TableHead>
                        <TableHead>
                          <span className="flex items-center gap-1"><Mail className="w-4 h-4" /> Email</span>
                        </TableHead>
                        <TableHead>
                          <span className="flex items-center gap-1"><Phone className="w-4 h-4" /> Phone</span>
                        </TableHead>
                        <TableHead>
                          <span className="flex items-center gap-1"><MapPin className="w-4 h-4" /> City</span>
                        </TableHead>
                        <TableHead>
                          <span className="flex items-center gap-1"><Building2 className="w-4 h-4" /> Account</span>
                        </TableHead>
                        <TableHead>
                          <span className="flex items-center gap-1"><Calendar className="w-4 h-4" /> Created</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(leadsData?.leads || []).map(lead => (
                        <TableRow key={lead.id} className="hover:bg-gray-50">
                          <TableCell>
                            <div className="flex items-center gap-3">
                              <div className="w-8 h-8 bg-purple-100 rounded-full flex items-center justify-center">
                                <span className="text-purple-600 text-sm font-medium">?</span>
                              </div>
                              <span className="font-medium text-gray-900">{lead.name || "Anonymous"}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-gray-500">{lead.email || "—"}</TableCell>
                          <TableCell>
                            {lead.phone ? (
                              <a href={`tel:${lead.phone}`} className="text-blue-600 hover:underline">{lead.phone}</a>
                            ) : "—"}
                          </TableCell>
                          <TableCell className="text-gray-600">{(lead as any).city || "—"}</TableCell>
                          <TableCell>
                            <Badge variant="outline" className="font-normal">{lead.businessAccountName || "Unknown"}</Badge>
                          </TableCell>
                          <TableCell className="text-gray-500">
                            {lead.createdAt ? (
                              <div>
                                <div>{format(new Date(lead.createdAt), "MMM d")}</div>
                                <div className="text-xs text-gray-400">{format(new Date(lead.createdAt), "h:mm a")}</div>
                              </div>
                            ) : "N/A"}
                          </TableCell>
                        </TableRow>
                      ))}
                      {(leadsData?.leads || []).length === 0 && (
                        <TableRow>
                          <TableCell colSpan={6} className="text-center py-12 text-gray-500">
                            No leads found
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                )}
              </div>

              {leadsTotalPages > 1 && (
                <div className="flex justify-between items-center p-4 border-t bg-white">
                  <span className="text-sm text-gray-500">
                    Page {leadsPage} of {leadsTotalPages}
                  </span>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" disabled={leadsPage <= 1} onClick={() => setLeadsPage(p => p - 1)}>
                      <ChevronLeft className="w-4 h-4 mr-1" /> Previous
                    </Button>
                    <Button variant="outline" size="sm" disabled={leadsPage >= leadsTotalPages} onClick={() => setLeadsPage(p => p + 1)}>
                      Next <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </TabsContent>

        <TabsContent value="conversations" className="mt-0 flex-1 flex flex-col">
          {!selectedGroup?.canViewConversations ? (
            <Card>
              <CardContent className="py-12 text-center">
                <MessageSquare className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                <h2 className="text-lg font-semibold mb-2">No Permission</h2>
                <p className="text-muted-foreground">You don't have permission to view conversations for this group.</p>
              </CardContent>
            </Card>
          ) : (
            <div className="flex flex-1 h-[calc(100vh-48px)] bg-gray-50 rounded-lg overflow-hidden border">
              <div className="w-full md:w-96 border-r border-gray-200 bg-white flex flex-col min-h-0 overflow-hidden">
                <div className="p-4 border-b border-gray-200">
                  <div className="flex items-center justify-between mb-3">
                    <h2 className="text-xl font-bold text-gray-900">Conversations</h2>
                    {selectedGroup?.canExportData && (
                      <Button variant="outline" size="sm" onClick={exportConversationsToExcel} disabled={isExportingConvo}>
                        {isExportingConvo ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                      </Button>
                    )}
                  </div>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-gray-400" />
                    <Input
                      type="text"
                      placeholder="Search conversations..."
                      value={convoSearch}
                      onChange={(e) => setConvoSearch(e.target.value)}
                      className="pl-10"
                    />
                  </div>
                </div>

                <div className="p-4 border-b border-gray-200 bg-gradient-to-br from-gray-50 to-white">
                  <div className="mb-3">
                    <label className="text-xs font-semibold text-gray-600 uppercase tracking-wider mb-2 block">
                      Filter by Date
                    </label>
                    <div className="flex flex-wrap gap-2">
                      {([
                        { key: 'today', label: 'Today' },
                        { key: 'yesterday', label: 'Yesterday' },
                        { key: 'last7', label: 'Last 7 Days' },
                        { key: 'currentMonth', label: 'Current Month' },
                        { key: 'lastMonth', label: 'Last Month' },
                        { key: 'custom', label: 'Custom Range' },
                        { key: 'all', label: 'Lifetime' },
                      ] as { key: DatePreset; label: string }[]).map(({ key, label }) => (
                        <button
                          key={key}
                          onClick={() => setConvoDatePreset(key)}
                          className={`px-3 py-2 text-xs font-medium rounded-lg transition-all duration-200 ${
                            convoDatePreset === key
                              ? 'bg-gradient-to-r from-purple-600 to-blue-600 text-white shadow-md shadow-purple-200'
                              : 'bg-white text-gray-700 border border-gray-200 hover:border-purple-300 hover:shadow-sm'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {convoDatePreset === 'custom' && (
                      <div className="flex items-center gap-2 mt-3">
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button variant="outline" size="sm" className="flex-1">
                              <Calendar className="w-4 h-4 mr-2" />
                              {convoFromDate ? format(convoFromDate, "MMM d") : "From"}
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-auto p-0" align="start">
                            <CalendarComponent mode="single" selected={convoFromDate} onSelect={setConvoFromDate} />
                          </PopoverContent>
                        </Popover>
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button variant="outline" size="sm" className="flex-1">
                              <Calendar className="w-4 h-4 mr-2" />
                              {convoToDate ? format(convoToDate, "MMM d") : "To"}
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-auto p-0" align="start">
                            <CalendarComponent mode="single" selected={convoToDate} onSelect={setConvoToDate} />
                          </PopoverContent>
                        </Popover>
                      </div>
                    )}
                  </div>
                  <AccountFilterSelect value={convoAccountFilter} onChange={setConvoAccountFilter} accounts={accountsForFilter} />
                </div>

                <div className="flex-1 overflow-y-auto overscroll-contain">
                  {loadingConversations ? (
                    <div className="flex justify-center py-8">
                      <div className="w-6 h-6 border-2 border-purple-600 border-t-transparent rounded-full animate-spin" />
                    </div>
                  ) : (conversationsData?.conversations || []).length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full p-4 text-center">
                      <MessageSquare className="w-12 h-12 text-gray-300 mb-3" />
                      <p className="text-sm text-gray-500">
                        {convoSearch ? 'No conversations found' : 'No conversations yet'}
                      </p>
                    </div>
                  ) : (
                    <div className="divide-y divide-gray-100">
                      {(conversationsData?.conversations || []).map((conversation) => (
                        <div
                          key={conversation.id}
                          onClick={() => setSelectedConversationId(conversation.id)}
                          className={`p-4 cursor-pointer hover:bg-gray-50 transition-colors ${
                            selectedConversationId === conversation.id ? 'bg-blue-50 border-l-4 border-blue-500' : ''
                          }`}
                        >
                          <div className="flex items-start gap-3">
                            <div className="w-10 h-10 bg-gradient-to-br from-purple-500 to-blue-600 rounded-full flex items-center justify-center flex-shrink-0">
                              <User className="w-5 h-5 text-white" />
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between mb-1">
                                <div className="flex items-center gap-2 min-w-0">
                                  <h3 className="font-semibold text-sm text-gray-900 truncate">
                                    {conversation.title || 'Untitled Conversation'}
                                  </h3>
                                  {conversation.visitorCity && (
                                    <span className="flex items-center gap-0.5 text-xs text-gray-500 flex-shrink-0">
                                      <MapPin className="w-3 h-3" />
                                      {conversation.visitorCity}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="flex items-center gap-2 mb-1">
                                <Badge variant="outline" className="text-xs">{conversation.businessAccountName || "Unknown"}</Badge>
                              </div>
                              <div className="flex items-center justify-between text-xs text-gray-500">
                                <span className="truncate">{formatConvoDate(conversation.createdAt)}</span>
                                <span className="ml-2 px-2 py-0.5 bg-purple-100 text-purple-700 rounded-full font-medium">
                                  {conversation.messageCount || 0}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  {convoTotalPages > 1 && (
                    <div className="border-t border-gray-200 p-4 bg-white">
                      <div className="flex items-center justify-between gap-2">
                        <Button variant="outline" size="sm" onClick={() => setConversationsPage(p => Math.max(1, p - 1))} disabled={conversationsPage === 1} className="flex items-center gap-1">
                          <ChevronLeft className="w-4 h-4" /> Previous
                        </Button>
                        <span className="text-sm text-gray-600 font-medium">Page {conversationsPage} of {convoTotalPages}</span>
                        <Button variant="outline" size="sm" onClick={() => setConversationsPage(p => Math.min(convoTotalPages, p + 1))} disabled={conversationsPage === convoTotalPages} className="flex items-center gap-1">
                          Next <ChevronRight className="w-4 h-4" />
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex-1 flex flex-col bg-gray-50 min-h-0 overflow-hidden">
                {selectedConversation ? (
                  <>
                    <div className="bg-white border-b border-gray-200 p-4">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-gradient-to-br from-purple-500 to-blue-600 rounded-full flex items-center justify-center">
                          <User className="w-5 h-5 text-white" />
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <h2 className="font-semibold text-gray-900">{selectedConversation.title || 'Untitled Conversation'}</h2>
                            {selectedConversation.visitorCity && (
                              <span className="flex items-center gap-1 text-xs text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                                <MapPin className="w-3 h-3" />
                                {selectedConversation.visitorCity}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-xs text-gray-500">
                            <span>{formatConvoDate(selectedConversation.createdAt)}</span>
                            <Badge variant="outline" className="text-xs">{selectedConversation.businessAccountName}</Badge>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex-1 overflow-y-auto overscroll-contain p-4 space-y-4">
                      {loadingMessages ? (
                        <div className="flex justify-center py-8">
                          <div className="w-6 h-6 border-2 border-purple-600 border-t-transparent rounded-full animate-spin" />
                        </div>
                      ) : (
                        messagesData.map((message) => (
                          <div key={message.id} className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                            {message.role === 'assistant' && (
                              <div className="flex items-start gap-3 max-w-[85%]">
                                <div className="w-8 h-8 bg-gradient-to-br from-purple-500 to-blue-600 rounded-full flex items-center justify-center flex-shrink-0">
                                  <Bot className="w-5 h-5 text-white" />
                                </div>
                                <div>
                                  <Card className="bg-white shadow-sm">
                                    <CardContent className="p-4">
                                      <div className="prose prose-sm max-w-none">
                                        <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}
                                          components={{
                                            p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
                                            ul: ({ children }) => <ul className="mb-2 pl-4 list-disc">{children}</ul>,
                                            ol: ({ children }) => <ol className="mb-2 pl-4 list-decimal">{children}</ol>,
                                            li: ({ children }) => <li className="mb-1">{children}</li>,
                                            code: ({ className, children }) => {
                                              const isInline = !className;
                                              return isInline ? (
                                                <code className="px-1.5 py-0.5 bg-gray-100 rounded text-sm">{children}</code>
                                              ) : (
                                                <code className={className}>{children}</code>
                                              );
                                            }
                                          }}
                                        >
                                          {message.content}
                                        </ReactMarkdown>
                                      </div>
                                    </CardContent>
                                  </Card>
                                  <p className="text-xs text-gray-500 mt-1 ml-1">{formatMsgTime(message.createdAt)}</p>
                                </div>
                              </div>
                            )}
                            {message.role === 'user' && (
                              <div className="flex flex-col items-end max-w-[85%]">
                                <div className="px-4 py-3 rounded-2xl text-white shadow-sm" style={{ background: 'linear-gradient(to right, #8B5CF6, #3B82F6)' }}>
                                  {message.imageUrl && (
                                    <div className="mb-2">
                                      <div className="flex items-center gap-1 text-xs text-white/80 mb-1">
                                        <ImageIcon className="w-3 h-3" />
                                        <span>Image search</span>
                                      </div>
                                      <img src={message.imageUrl} alt="User uploaded" className="w-full max-w-[200px] rounded-lg border border-white/20" />
                                    </div>
                                  )}
                                  <p className="text-sm whitespace-pre-wrap break-words">{message.content}</p>
                                </div>
                                <p className="text-xs text-gray-500 mt-1 mr-1">{formatMsgTime(message.createdAt)}</p>
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex-1 flex items-center justify-center text-center p-4">
                    <div>
                      <MessageSquare className="w-16 h-16 text-gray-300 mx-auto mb-4" />
                      <h3 className="text-lg font-medium text-gray-900 mb-2">Select a conversation</h3>
                      <p className="text-sm text-gray-500">Choose a conversation from the list to view messages</p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </TabsContent>

        <TabsContent value="analytics">
          {!selectedGroup?.canViewAnalytics ? (
            <Card>
              <CardContent className="py-12 text-center">
                <BarChart3 className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                <h2 className="text-lg font-semibold mb-2">No Permission</h2>
                <p className="text-muted-foreground">You don't have permission to view analytics for this group.</p>
              </CardContent>
            </Card>
          ) : (
        <div className="space-y-8">
          {/* Elegant Header with Date Filters */}
          <div className="bg-gradient-to-br from-slate-50 to-gray-50 rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
            <div className="p-6 pb-4">
              <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 bg-gradient-to-br from-purple-500 to-indigo-600 rounded-xl flex items-center justify-center shadow-lg shadow-purple-200">
                    <BarChart3 className="w-6 h-6 text-white" />
                  </div>
                  <div>
                    <h1 className="text-2xl font-bold text-gray-900">Analytics Overview</h1>
                    <p className="text-sm text-gray-500">Performance metrics across all accounts</p>
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={downloadAnalyticsPDF}
                  disabled={!analyticsData}
                  className="flex items-center gap-2 rounded-full px-4"
                >
                  <Download className="w-4 h-4" />
                  Download PDF
                </Button>
              </div>
              
              {/* Date Filter Pills */}
              <div className="flex flex-wrap items-center gap-2">
                {([
                  { key: 'today', label: 'Today' },
                  { key: 'yesterday', label: 'Yesterday' },
                  { key: 'last7', label: 'Last 7 Days' },
                  { key: 'currentMonth', label: 'Current Month' },
                  { key: 'lastMonth', label: 'Last Month' },
                  { key: 'custom', label: 'Custom Range' },
                  { key: 'all', label: 'Lifetime' },
                ] as { key: DatePreset; label: string }[]).map(({ key, label }) => (
                  <button
                    key={key}
                    onClick={() => setAnalyticsDatePreset(key)}
                    className={`px-4 py-2 text-sm font-medium rounded-full transition-all duration-200 ${
                      analyticsDatePreset === key
                        ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-md shadow-purple-200'
                        : 'bg-white text-gray-600 border border-gray-200 hover:border-purple-300 hover:text-purple-600 hover:shadow-sm'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              
              {analyticsDatePreset === 'custom' && (
                <div className="flex items-center gap-3 mt-4 pt-4 border-t border-gray-100">
                  <span className="text-sm text-gray-500">Select range:</span>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button variant="outline" size="sm" className="rounded-full px-4">
                        <Calendar className="w-4 h-4 mr-2" />
                        {analyticsFromDate ? format(analyticsFromDate, "MMM d, yyyy") : "Start date"}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <CalendarComponent mode="single" selected={analyticsFromDate} onSelect={setAnalyticsFromDate} />
                    </PopoverContent>
                  </Popover>
                  <span className="text-gray-400">→</span>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button variant="outline" size="sm" className="rounded-full px-4">
                        <Calendar className="w-4 h-4 mr-2" />
                        {analyticsToDate ? format(analyticsToDate, "MMM d, yyyy") : "End date"}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <CalendarComponent mode="single" selected={analyticsToDate} onSelect={setAnalyticsToDate} />
                    </PopoverContent>
                  </Popover>
                </div>
              )}
            </div>
            
            {/* Date Range Indicator */}
            <div className="px-6 py-3 bg-white/60 border-t border-gray-100">
              <p className="text-sm text-gray-500">
                <span className="font-medium text-gray-700">Showing data from</span>{' '}
                {(() => {
                  const { from, to } = getDateRange(analyticsDatePreset, analyticsFromDate, analyticsToDate);
                  if (from && to) {
                    return <span className="text-purple-600 font-medium">{format(from, "MMMM d, yyyy")} to {format(to, "MMMM d, yyyy")}</span>;
                  }
                  return <span className="text-purple-600 font-medium">all time</span>;
                })()}
              </p>
            </div>
          </div>

          {loadingAnalytics ? (
            <div className="flex justify-center py-16">
              <div className="flex flex-col items-center gap-3">
                <div className="w-10 h-10 border-3 border-purple-600 border-t-transparent rounded-full animate-spin" />
                <p className="text-sm text-gray-500">Loading analytics...</p>
              </div>
            </div>
          ) : analyticsData ? (
            <>
              {/* Metrics Cards */}
              <div className="grid gap-5 md:grid-cols-3">
                <div className="bg-white rounded-2xl border border-gray-100 p-6 shadow-sm hover:shadow-md transition-shadow">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="w-10 h-10 bg-gradient-to-br from-emerald-400 to-emerald-600 rounded-xl flex items-center justify-center">
                      <Contact className="w-5 h-5 text-white" />
                    </div>
                    <span className="text-sm font-medium text-gray-500">Total Leads</span>
                  </div>
                  <p className="text-4xl font-bold text-gray-900">{(analyticsData.totals?.leads || 0).toLocaleString()}</p>
                </div>
                
                <div className="bg-white rounded-2xl border border-gray-100 p-6 shadow-sm hover:shadow-md transition-shadow">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="w-10 h-10 bg-gradient-to-br from-blue-400 to-blue-600 rounded-xl flex items-center justify-center">
                      <MessageSquare className="w-5 h-5 text-white" />
                    </div>
                    <span className="text-sm font-medium text-gray-500">Conversations</span>
                  </div>
                  <p className="text-4xl font-bold text-gray-900">{(analyticsData.totals?.conversations || 0).toLocaleString()}</p>
                </div>
                
                <div className="bg-white rounded-2xl border border-gray-100 p-6 shadow-sm hover:shadow-md transition-shadow">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="w-10 h-10 bg-gradient-to-br from-violet-400 to-violet-600 rounded-xl flex items-center justify-center">
                      <TrendingUp className="w-5 h-5 text-white" />
                    </div>
                    <span className="text-sm font-medium text-gray-500">Conversion Rate</span>
                  </div>
                  <p className="text-4xl font-bold text-gray-900">
                    {(analyticsData.totals?.conversations || 0) > 0 
                      ? ((analyticsData.totals?.leads || 0) / (analyticsData.totals?.conversations || 1) * 100).toFixed(1)
                      : '0.0'}%
                  </p>
                </div>
              </div>

              {/* Account Breakdown Table */}
              <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                <div className="px-6 py-5 border-b border-gray-100 bg-gradient-to-r from-gray-50 to-white">
                  <h2 className="text-lg font-semibold text-gray-900">Account Breakdown</h2>
                  <p className="text-sm text-gray-500 mt-1">Detailed metrics per business account in this group</p>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-gray-50/50">
                        <TableHead className="font-semibold text-gray-700">Account</TableHead>
                        <TableHead className="text-center font-semibold text-gray-700">Leads</TableHead>
                        <TableHead className="text-center font-semibold text-gray-700">Conversations</TableHead>
                        <TableHead className="text-center font-semibold text-gray-700">Conversion</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(analyticsData.accountBreakdown || []).map((account, index) => (
                        <TableRow key={account.businessAccountId} className={index % 2 === 0 ? 'bg-white' : 'bg-gray-50/30'}>
                          <TableCell>
                            <div className="flex items-center gap-3">
                              <div className="w-8 h-8 bg-gradient-to-br from-purple-100 to-indigo-100 rounded-lg flex items-center justify-center">
                                <Building2 className="w-4 h-4 text-purple-600" />
                              </div>
                              <span className="font-medium text-gray-900">{account.businessName || "Unknown"}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-center">
                            <span className={`inline-flex items-center justify-center min-w-[40px] px-2 py-1 rounded-full text-sm font-medium ${
                              (account.leads || 0) > 0 ? 'bg-emerald-100 text-emerald-700' : 'text-gray-400'
                            }`}>
                              {account.leads || 0}
                            </span>
                          </TableCell>
                          <TableCell className="text-center">
                            <span className={`inline-flex items-center justify-center min-w-[40px] px-2 py-1 rounded-full text-sm font-medium ${
                              (account.conversations || 0) > 0 ? 'bg-blue-100 text-blue-700' : 'text-gray-400'
                            }`}>
                              {account.conversations || 0}
                            </span>
                          </TableCell>
                          <TableCell className="text-center">
                            <span className={`inline-flex items-center justify-center min-w-[40px] px-2 py-1 rounded-full text-sm font-medium ${
                              (account.conversations || 0) > 0 && (account.leads || 0) > 0 ? 'bg-violet-100 text-violet-700' : 'text-gray-400'
                            }`}>
                              {(account.conversations || 0) > 0 
                                ? ((account.leads || 0) / (account.conversations || 1) * 100).toFixed(1)
                                : '0.0'}%
                            </span>
                          </TableCell>
                        </TableRow>
                      ))}
                      {(analyticsData.accountBreakdown || []).length === 0 && (
                        <TableRow>
                          <TableCell colSpan={4} className="text-center py-12 text-gray-500">
                            No accounts found in this group
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </>
          ) : null}
        </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
