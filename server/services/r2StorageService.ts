import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { randomUUID } from "crypto";
import path from "path";

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicUrl?: string;
}

class R2StorageService {
  private client: S3Client | null = null;
  private bucketName: string = "";
  private publicUrl: string = "";
  private isConfigured: boolean = false;
  private initPromise: Promise<void> | null = null;
  private configSource: "database" | "environment" | "none" = "none";

  constructor() {
    this.initFromEnv();
  }

  private initFromEnv() {
    const accountId = process.env.R2_ACCOUNT_ID;
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
    const bucketName = process.env.R2_BUCKET_NAME;
    const publicUrl = process.env.R2_PUBLIC_URL;

    if (!accountId || !accessKeyId || !secretAccessKey || !bucketName) {
      console.log("[R2 Storage] Environment variables not set. Will check database on first use.");
      this.isConfigured = false;
      return;
    }

    this.configureClient({
      accountId,
      accessKeyId,
      secretAccessKey,
      bucketName,
      publicUrl,
    });
    this.configSource = "environment";
  }

  private configureClient(config: R2Config) {
    try {
      this.client = new S3Client({
        region: "auto",
        endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      });

      this.bucketName = config.bucketName;
      
      const trimmedPublicUrl = config.publicUrl?.trim();
      if (trimmedPublicUrl && trimmedPublicUrl.length > 0) {
        this.publicUrl = trimmedPublicUrl;
      } else {
        this.publicUrl = `https://pub-${config.accountId}.r2.dev`;
      }
      
      this.isConfigured = true;
      console.log("[R2 Storage] Initialized successfully with bucket:", config.bucketName, "publicUrl:", this.publicUrl);
    } catch (error) {
      console.error("[R2 Storage] Failed to initialize:", error);
      this.isConfigured = false;
    }
  }

  async initFromDatabase(): Promise<boolean> {
    if (this.isConfigured && this.configSource === "database") {
      return true;
    }

    try {
      const { systemSettingsService } = await import("./systemSettingsService");
      const config = await systemSettingsService.getR2Config();
      
      if (config && config.accountId && config.accessKeyId && config.secretAccessKey && config.bucketName) {
        this.configureClient(config);
        this.configSource = "database";
        console.log("[R2 Storage] Loaded configuration from database");
        return true;
      }
    } catch (error) {
      console.error("[R2 Storage] Error loading from database:", error);
    }
    
    return false;
  }

  async ensureInitialized(): Promise<boolean> {
    if (this.isConfigured) {
      return true;
    }

    if (!this.initPromise) {
      this.initPromise = this.initFromDatabase().then(success => {
        if (!success) {
          console.log("[R2 Storage] Not configured - files will be stored locally.");
        }
        this.initPromise = null;
      });
    }

    await this.initPromise;
    return this.isConfigured;
  }

  isEnabled(): boolean {
    return this.isConfigured;
  }

  async refreshFromDatabase(): Promise<boolean> {
    this.client = null;
    this.isConfigured = false;
    this.configSource = "none";
    
    const envConfigured = this.tryEnvConfig();
    if (envConfigured) {
      return true;
    }
    
    return await this.initFromDatabase();
  }

  private tryEnvConfig(): boolean {
    const accountId = process.env.R2_ACCOUNT_ID;
    const accessKeyId = process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
    const bucketName = process.env.R2_BUCKET_NAME;
    const publicUrl = process.env.R2_PUBLIC_URL;

    if (accountId && accessKeyId && secretAccessKey && bucketName) {
      this.configureClient({
        accountId,
        accessKeyId,
        secretAccessKey,
        bucketName,
        publicUrl,
      });
      this.configSource = "environment";
      return true;
    }
    return false;
  }

  getConfigSource(): "database" | "environment" | "none" {
    return this.configSource;
  }

  async uploadFile(
    fileBuffer: Buffer,
    originalFilename: string,
    folder: string,
    contentType: string,
    businessAccountId?: string
  ): Promise<{ success: boolean; url?: string; key?: string; error?: string }> {
    await this.ensureInitialized();
    
    if (!this.isConfigured || !this.client) {
      return { success: false, error: "R2 storage not configured" };
    }

    try {
      const ext = path.extname(originalFilename);
      const timestamp = Date.now();
      const uniqueId = randomUUID();
      
      let key: string;
      if (businessAccountId) {
        key = `${folder}/${businessAccountId}/${timestamp}-${uniqueId}${ext}`;
      } else {
        key = `${folder}/${timestamp}-${uniqueId}${ext}`;
      }

      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: fileBuffer,
        ContentType: contentType,
      });

      await this.client.send(command);

      const url = `${this.publicUrl}/${key}`;
      console.log("[R2 Storage] File uploaded successfully:", key);
      
      return { success: true, url, key };
    } catch (error: any) {
      console.error("[R2 Storage] Upload failed:", error);
      return { success: false, error: error.message };
    }
  }

  async uploadWithExactKey(
    fileBuffer: Buffer,
    key: string,
    contentType: string
  ): Promise<{ success: boolean; url?: string; key?: string; error?: string }> {
    await this.ensureInitialized();
    
    if (!this.isConfigured || !this.client) {
      return { success: false, error: "R2 storage not configured" };
    }

    try {
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: fileBuffer,
        ContentType: contentType,
      });

      await this.client.send(command);

      const url = `${this.publicUrl}/${key}`;
      console.log("[R2 Storage] File uploaded with exact key:", key);
      
      return { success: true, url, key };
    } catch (error: any) {
      console.error("[R2 Storage] Upload failed:", error);
      return { success: false, error: error.message };
    }
  }

  async deleteFile(key: string): Promise<{ success: boolean; error?: string }> {
    await this.ensureInitialized();
    
    if (!this.isConfigured || !this.client) {
      return { success: false, error: "R2 storage not configured" };
    }

    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });

      await this.client.send(command);
      console.log("[R2 Storage] File deleted successfully:", key);
      
      return { success: true };
    } catch (error: any) {
      console.error("[R2 Storage] Delete failed:", error);
      return { success: false, error: error.message };
    }
  }

  async getFile(key: string): Promise<{ success: boolean; data?: Buffer; contentType?: string; error?: string }> {
    await this.ensureInitialized();
    
    if (!this.isConfigured || !this.client) {
      return { success: false, error: "R2 storage not configured" };
    }

    try {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });

      const response = await this.client.send(command);
      
      if (!response.Body) {
        return { success: false, error: "File not found" };
      }

      const chunks: Uint8Array[] = [];
      for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);

      return { 
        success: true, 
        data, 
        contentType: response.ContentType 
      };
    } catch (error: any) {
      console.error("[R2 Storage] Get file failed:", error);
      return { success: false, error: error.message };
    }
  }

  getPublicUrl(key: string): string {
    return `${this.publicUrl}/${key}`;
  }

  extractKeyFromUrl(url: string): string | null {
    if (!url) return null;
    
    // Check against configured public URL first
    if (this.publicUrl && url.startsWith(this.publicUrl)) {
      return url.replace(`${this.publicUrl}/`, "");
    }
    
    // Handle R2 URLs with .r2.dev or .r2.cloudflarestorage.com patterns
    if (url.startsWith("https://")) {
      try {
        const urlObj = new URL(url);
        // Extract the path (remove leading slash)
        const path = urlObj.pathname.slice(1);
        if (path) {
          console.log('[R2 Storage] Extracted key from URL path:', path);
          return path;
        }
      } catch (e) {
        console.error('[R2 Storage] Failed to parse URL:', url, e);
      }
    }
    
    return null;
  }

  async listFiles(prefix: string): Promise<{ success: boolean; files?: { key: string; size: number; lastModified: Date }[]; error?: string }> {
    await this.ensureInitialized();
    
    if (!this.isConfigured || !this.client) {
      return { success: false, error: "R2 storage not configured" };
    }

    try {
      const command = new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: prefix,
      });

      const response = await this.client.send(command);
      
      const files = (response.Contents || []).map(obj => ({
        key: obj.Key || "",
        size: obj.Size || 0,
        lastModified: obj.LastModified || new Date(),
      }));

      return { success: true, files };
    } catch (error: any) {
      console.error("[R2 Storage] List files failed:", error);
      return { success: false, error: error.message };
    }
  }
}

export const r2Storage = new R2StorageService();
