import { spawn } from "child_process";
import { gzip, gunzip } from "zlib";
import { promisify } from "util";
import { r2Storage } from "./r2StorageService";
import { backupJobManager, BackupJobStatus } from "./backupJobManager";
import { storage } from "../storage";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

interface RestoreResult {
  success: boolean;
  error?: string;
  duration?: number;
}

interface BackupResult {
  success: boolean;
  filename?: string;
  size?: number;
  type?: "daily" | "weekly" | "monthly";
  error?: string;
  duration?: number;
}

interface BackupFile {
  key: string;
  size: number;
  lastModified: Date;
  type: "daily" | "weekly" | "monthly";
}

const BACKUP_PREFIX = "database-backups";
const RETENTION_DAYS = {
  daily: 3,
  weekly: 28,
  monthly: 90,
};

const PG_DUMP_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_TIMEOUT_MS = 3 * 60 * 1000;

class DatabaseBackupService {
  private getBackupType(date: Date): "daily" | "weekly" | "monthly" {
    const dayOfMonth = date.getDate();
    const dayOfWeek = date.getDay();

    if (dayOfMonth === 1) {
      return "monthly";
    }
    if (dayOfWeek === 0) {
      return "weekly";
    }
    return "daily";
  }

  private formatDate(date: Date): string {
    return date.toISOString().split("T")[0];
  }

  private getBackupFilename(type: "daily" | "weekly" | "monthly", date: Date): string {
    const dateStr = this.formatDate(date);
    return `${BACKUP_PREFIX}/${type}/backup_${dateStr}.sql.gz`;
  }

  private log(stage: string, message: string, data?: any): void {
    const timestamp = new Date().toISOString();
    const logMessage = `[Database Backup] [${stage}] ${message}`;
    if (data) {
      console.log(logMessage, data);
    } else {
      console.log(logMessage);
    }
  }

  private logError(stage: string, message: string, error?: any): void {
    const timestamp = new Date().toISOString();
    console.error(`[Database Backup] [${stage}] ERROR: ${message}`, error || '');
  }

  private async runPgDump(databaseUrl: string): Promise<{ data: Buffer; duration: number }> {
    return new Promise((resolve, reject) => {
      const startTime = Date.now();
      const chunks: Buffer[] = [];
      const errorChunks: string[] = [];

      this.log('PG_DUMP', 'Starting pg_dump process...');

      const pgDump = spawn('pg_dump', [databaseUrl, '--no-owner', '--no-acl'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: PG_DUMP_TIMEOUT_MS,
      });

      const timeoutId = setTimeout(() => {
        this.logError('PG_DUMP', `Timeout after ${PG_DUMP_TIMEOUT_MS / 1000} seconds`);
        pgDump.kill('SIGTERM');
        reject(new Error(`pg_dump timed out after ${PG_DUMP_TIMEOUT_MS / 1000} seconds`));
      }, PG_DUMP_TIMEOUT_MS);

      pgDump.stdout.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      pgDump.stderr.on('data', (chunk: Buffer) => {
        errorChunks.push(chunk.toString());
      });

      pgDump.on('close', (code) => {
        clearTimeout(timeoutId);
        const duration = Date.now() - startTime;

        if (code === 0) {
          const data = Buffer.concat(chunks);
          this.log('PG_DUMP', `Completed successfully in ${(duration / 1000).toFixed(1)}s`, {
            sizeBytes: data.length,
            sizeMB: (data.length / 1024 / 1024).toFixed(2)
          });
          resolve({ data, duration });
        } else {
          const errorMsg = errorChunks.join('') || `pg_dump exited with code ${code}`;
          this.logError('PG_DUMP', `Failed with exit code ${code}`, errorMsg);
          reject(new Error(`pg_dump failed: ${errorMsg}`));
        }
      });

      pgDump.on('error', (error) => {
        clearTimeout(timeoutId);
        this.logError('PG_DUMP', 'Process error', error);
        reject(new Error(`pg_dump process error: ${error.message}`));
      });
    });
  }

  private async compressData(data: Buffer): Promise<{ compressed: Buffer; duration: number }> {
    const startTime = Date.now();
    this.log('COMPRESS', `Compressing ${(data.length / 1024 / 1024).toFixed(2)} MB of data...`);

    const compressed = await gzipAsync(data, { level: 6 });
    const duration = Date.now() - startTime;
    const ratio = ((1 - compressed.length / data.length) * 100).toFixed(1);

    this.log('COMPRESS', `Completed in ${(duration / 1000).toFixed(1)}s`, {
      originalMB: (data.length / 1024 / 1024).toFixed(2),
      compressedMB: (compressed.length / 1024 / 1024).toFixed(2),
      compressionRatio: `${ratio}%`
    });

    return { compressed, duration };
  }

  private async uploadToR2(data: Buffer, filename: string): Promise<{ duration: number }> {
    const startTime = Date.now();
    this.log('UPLOAD', `Uploading ${(data.length / 1024 / 1024).toFixed(2)} MB to R2...`, { filename });

    const uploadResult = await r2Storage.uploadWithExactKey(
      data,
      filename,
      "application/gzip"
    );

    const duration = Date.now() - startTime;

    if (!uploadResult.success) {
      this.logError('UPLOAD', 'Failed to upload to R2', uploadResult.error);
      throw new Error(`R2 upload failed: ${uploadResult.error}`);
    }

    this.log('UPLOAD', `Completed in ${(duration / 1000).toFixed(1)}s`, {
      url: uploadResult.url
    });

    return { duration };
  }

  async createBackup(jobId?: string, triggeredBy: string = 'system'): Promise<BackupResult> {
    const overallStartTime = Date.now();
    const now = new Date();
    const backupType = this.getBackupType(now);
    const filename = this.getBackupFilename(backupType, now);
    const correlationId = jobId || `backup_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const updateProgress = (status: BackupJobStatus, message: string, progress: number) => {
      if (jobId) {
        backupJobManager.setStatus(jobId, status, message, progress);
      }
    };

    this.log('START', `Beginning ${backupType} backup`, { filename, correlationId });
    updateProgress('pending', 'Initializing backup...', 5);

    // Create persistent backup job record
    try {
      await storage.createBackupJob({
        correlationId,
        operation: 'create',
        status: 'running',
        backupType,
        backupKey: filename,
        triggeredBy,
      });
    } catch (dbError) {
      this.logError('DB_LOG', 'Failed to create backup job record', dbError);
    }

    try {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        const errorMsg = "Database connection not configured";
        this.logError('CONFIG', 'DATABASE_URL environment variable not set');
        const result = { success: false, error: errorMsg };
        if (jobId) backupJobManager.completeJob(jobId, result);
        await this.updateBackupJobFailed(correlationId, errorMsg, 'DATABASE_URL environment variable not set');
        return result;
      }

      this.log('CONFIG', 'Database URL found, checking R2 storage...');
      updateProgress('pending', 'Checking R2 storage configuration...', 10);
      
      const r2Configured = await r2Storage.ensureInitialized();
      if (!r2Configured) {
        const errorMsg = "Cloud storage not configured. Please configure R2 settings first.";
        this.logError('CONFIG', 'R2 storage is not configured');
        const result = { success: false, error: errorMsg };
        if (jobId) backupJobManager.completeJob(jobId, result);
        await this.updateBackupJobFailed(correlationId, errorMsg, 'R2 storage environment variables not set');
        return result;
      }
      
      this.log('CONFIG', 'R2 storage is configured and ready');
      updateProgress('dumping', 'Running database dump (pg_dump)...', 15);

      const { data: sqlData, duration: dumpDuration } = await this.runPgDump(databaseUrl);

      if (sqlData.length === 0) {
        const errorMsg = "Database dump returned no data";
        this.logError('PG_DUMP', 'pg_dump returned empty data');
        const result = { success: false, error: errorMsg };
        if (jobId) backupJobManager.completeJob(jobId, result);
        await this.updateBackupJobFailed(correlationId, errorMsg, 'pg_dump command returned empty output');
        return result;
      }

      const sizeMB = (sqlData.length / 1024 / 1024).toFixed(1);
      updateProgress('compressing', `Compressing ${sizeMB} MB of data...`, 50);

      const { compressed, duration: compressDuration } = await this.compressData(sqlData);

      const compressedMB = (compressed.length / 1024 / 1024).toFixed(1);
      updateProgress('uploading', `Uploading ${compressedMB} MB to cloud storage...`, 75);

      const { duration: uploadDuration } = await this.uploadToR2(compressed, filename);

      const totalDuration = Date.now() - overallStartTime;
      const compressionRatio = ((1 - compressed.length / sqlData.length) * 100).toFixed(1);

      this.log('COMPLETE', `Backup completed successfully`, {
        type: backupType,
        filename,
        originalSizeMB: (sqlData.length / 1024 / 1024).toFixed(2),
        compressedSizeMB: (compressed.length / 1024 / 1024).toFixed(2),
        dumpDurationSec: (dumpDuration / 1000).toFixed(1),
        compressDurationSec: (compressDuration / 1000).toFixed(1),
        uploadDurationSec: (uploadDuration / 1000).toFixed(1),
        totalDurationSec: (totalDuration / 1000).toFixed(1)
      });

      // Update persistent job record with success
      try {
        await storage.updateBackupJob(correlationId, {
          status: 'completed',
          fileSizeBytes: String(compressed.length),
          durationMs: String(totalDuration),
          metadata: {
            originalSizeBytes: sqlData.length,
            compressionRatio,
            dumpDurationMs: dumpDuration,
            compressDurationMs: compressDuration,
            uploadDurationMs: uploadDuration,
          },
        });
      } catch (dbError) {
        this.logError('DB_LOG', 'Failed to update backup job record', dbError);
      }

      this.log('CLEANUP', 'Starting old backup cleanup...');
      await this.cleanupOldBackups();

      const result = {
        success: true,
        filename,
        size: compressed.length,
        type: backupType,
        duration: totalDuration,
      };

      if (jobId) backupJobManager.completeJob(jobId, result);

      return result;
    } catch (error: any) {
      const totalDuration = Date.now() - overallStartTime;
      const userFriendlyError = this.getUserFriendlyError(error);
      this.logError('FAILED', `Backup failed after ${(totalDuration / 1000).toFixed(1)}s`, {
        error: error.message,
        stack: error.stack
      });
      
      await this.updateBackupJobFailed(correlationId, userFriendlyError, error.stack || error.message, totalDuration);
      
      const result = { success: false, error: userFriendlyError, duration: totalDuration };
      if (jobId) backupJobManager.completeJob(jobId, result);
      return result;
    }
  }

  private getUserFriendlyError(error: any): string {
    const message = error.message || String(error);
    if (message.includes('pg_dump')) {
      return 'Database export failed. Please try again or contact support.';
    }
    if (message.includes('R2') || message.includes('upload') || message.includes('S3')) {
      return 'Failed to upload backup to cloud storage. Please check your storage configuration.';
    }
    if (message.includes('timeout') || message.includes('Timeout')) {
      return 'Backup operation timed out. The database may be too large or the connection is slow.';
    }
    if (message.includes('permission') || message.includes('Permission') || message.includes('access')) {
      return 'Permission denied. Please check database and storage access rights.';
    }
    return 'Backup failed. Please try again or contact support if the issue persists.';
  }

  private async updateBackupJobFailed(correlationId: string, userError: string, technicalDetails: string, durationMs?: number): Promise<void> {
    try {
      await storage.updateBackupJob(correlationId, {
        status: 'failed',
        errorMessage: userError,
        errorDetails: technicalDetails,
        durationMs: durationMs ? String(durationMs) : undefined,
      });
    } catch (dbError) {
      this.logError('DB_LOG', 'Failed to update backup job failure record', dbError);
    }
  }

  async listBackups(): Promise<BackupFile[]> {
    const isConfigured = await r2Storage.ensureInitialized();
    if (!isConfigured) {
      this.logError('LIST', 'R2 storage not configured');
      return [];
    }

    const result = await r2Storage.listFiles(BACKUP_PREFIX);
    
    if (!result.success || !result.files) {
      this.logError('LIST', 'Failed to list backups from R2', result.error);
      return [];
    }

    return result.files
      .filter(f => f.key.endsWith(".sql.gz"))
      .map(f => {
        let type: "daily" | "weekly" | "monthly" = "daily";
        if (f.key.includes("/weekly/")) type = "weekly";
        if (f.key.includes("/monthly/")) type = "monthly";
        
        return {
          key: f.key,
          size: f.size,
          lastModified: f.lastModified,
          type,
        };
      })
      .sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
  }

  async cleanupOldBackups(): Promise<{ deleted: number; errors: number }> {
    const now = new Date();
    const backups = await this.listBackups();
    
    let deleted = 0;
    let errors = 0;

    for (const backup of backups) {
      const retentionDays = RETENTION_DAYS[backup.type];
      const ageMs = now.getTime() - backup.lastModified.getTime();
      const ageDays = ageMs / (1000 * 60 * 60 * 24);

      if (ageDays > retentionDays) {
        this.log('CLEANUP', `Deleting old ${backup.type} backup: ${backup.key} (${ageDays.toFixed(1)} days old)`);
        
        const deleteResult = await r2Storage.deleteFile(backup.key);
        if (deleteResult.success) {
          deleted++;
        } else {
          this.logError('CLEANUP', `Failed to delete ${backup.key}`, deleteResult.error);
          errors++;
        }
      }
    }

    if (deleted > 0) {
      this.log('CLEANUP', `Cleanup complete: ${deleted} old backups deleted`);
    } else {
      this.log('CLEANUP', 'No old backups to clean up');
    }

    return { deleted, errors };
  }

  async getBackupStats(): Promise<{
    totalBackups: number;
    totalSize: number;
    byType: { daily: number; weekly: number; monthly: number };
    oldestBackup: Date | null;
    newestBackup: Date | null;
  }> {
    const backups = await this.listBackups();
    
    const stats = {
      totalBackups: backups.length,
      totalSize: backups.reduce((sum, b) => sum + b.size, 0),
      byType: { daily: 0, weekly: 0, monthly: 0 },
      oldestBackup: backups.length > 0 ? backups[backups.length - 1].lastModified : null,
      newestBackup: backups.length > 0 ? backups[0].lastModified : null,
    };

    for (const backup of backups) {
      stats.byType[backup.type]++;
    }

    return stats;
  }

  async restoreBackup(backupKey: string, triggeredBy: string = 'manual'): Promise<RestoreResult> {
    const overallStartTime = Date.now();
    const correlationId = `restore_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    
    // Extract backup type from key
    let backupType: 'daily' | 'weekly' | 'monthly' = 'daily';
    if (backupKey.includes('/weekly/')) backupType = 'weekly';
    if (backupKey.includes('/monthly/')) backupType = 'monthly';
    
    this.log('RESTORE_START', `Beginning restore from backup`, { backupKey, correlationId });

    // Create persistent restore job record
    try {
      await storage.createBackupJob({
        correlationId,
        operation: 'restore',
        status: 'running',
        backupType,
        backupKey,
        triggeredBy,
      });
    } catch (dbError) {
      this.logError('DB_LOG', 'Failed to create restore job record', dbError);
    }

    try {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        const errorMsg = "Database connection not configured";
        this.logError('RESTORE_CONFIG', 'DATABASE_URL environment variable not set');
        await this.updateBackupJobFailed(correlationId, errorMsg, 'DATABASE_URL environment variable not set');
        return { success: false, error: errorMsg };
      }

      const isConfigured = await r2Storage.ensureInitialized();
      if (!isConfigured) {
        const errorMsg = "Cloud storage not configured";
        this.logError('RESTORE_CONFIG', 'R2 storage not configured');
        await this.updateBackupJobFailed(correlationId, errorMsg, 'R2 storage environment variables not set');
        return { success: false, error: errorMsg };
      }

      this.log('RESTORE_DOWNLOAD', `Downloading backup from R2...`, { backupKey });
      const downloadStartTime = Date.now();
      
      const downloadResult = await r2Storage.getFile(backupKey);
      if (!downloadResult.success || !downloadResult.data) {
        const errorMsg = "Failed to download backup file from cloud storage";
        this.logError('RESTORE_DOWNLOAD', 'Failed to download backup', downloadResult.error);
        await this.updateBackupJobFailed(correlationId, errorMsg, downloadResult.error || 'R2 getFile failed');
        return { success: false, error: errorMsg };
      }

      const downloadDuration = Date.now() - downloadStartTime;
      this.log('RESTORE_DOWNLOAD', `Downloaded in ${(downloadDuration / 1000).toFixed(1)}s`, {
        sizeMB: (downloadResult.data.length / 1024 / 1024).toFixed(2)
      });

      this.log('RESTORE_DECOMPRESS', `Decompressing backup...`);
      const decompressStartTime = Date.now();
      
      const sqlData = await gunzipAsync(downloadResult.data);
      const decompressDuration = Date.now() - decompressStartTime;
      
      this.log('RESTORE_DECOMPRESS', `Decompressed in ${(decompressDuration / 1000).toFixed(1)}s`, {
        compressedMB: (downloadResult.data.length / 1024 / 1024).toFixed(2),
        decompressedMB: (sqlData.length / 1024 / 1024).toFixed(2)
      });

      this.log('RESTORE_PSQL', `Restoring database...`);
      const restoreStartTime = Date.now();
      
      const { duration: restoreDuration } = await this.runPsqlRestore(databaseUrl, sqlData);

      const totalDuration = Date.now() - overallStartTime;

      this.log('RESTORE_COMPLETE', `Restore completed successfully`, {
        backupKey,
        downloadDurationSec: (downloadDuration / 1000).toFixed(1),
        decompressDurationSec: (decompressDuration / 1000).toFixed(1),
        restoreDurationSec: (restoreDuration / 1000).toFixed(1),
        totalDurationSec: (totalDuration / 1000).toFixed(1)
      });

      // Update persistent job record with success
      try {
        await storage.updateBackupJob(correlationId, {
          status: 'completed',
          fileSizeBytes: String(downloadResult.data.length),
          durationMs: String(totalDuration),
          metadata: {
            downloadDurationMs: downloadDuration,
            decompressDurationMs: decompressDuration,
            restoreDurationMs: restoreDuration,
            decompressedSizeBytes: sqlData.length,
          },
        });
      } catch (dbError) {
        this.logError('DB_LOG', 'Failed to update restore job record', dbError);
      }

      return { success: true, duration: totalDuration };
    } catch (error: any) {
      const totalDuration = Date.now() - overallStartTime;
      const userFriendlyError = this.getRestoreUserFriendlyError(error);
      this.logError('RESTORE_FAILED', `Restore failed after ${(totalDuration / 1000).toFixed(1)}s`, {
        error: error.message,
        stack: error.stack
      });
      await this.updateBackupJobFailed(correlationId, userFriendlyError, error.stack || error.message, totalDuration);
      return { success: false, error: userFriendlyError, duration: totalDuration };
    }
  }

  private getRestoreUserFriendlyError(error: any): string {
    const message = error.message || String(error);
    if (message.includes('psql') || message.includes('PSQL')) {
      return 'Database restore failed. The backup file may be corrupted or incompatible.';
    }
    if (message.includes('gunzip') || message.includes('decompress') || message.includes('incorrect header')) {
      return 'Failed to decompress backup file. The file may be corrupted.';
    }
    if (message.includes('download') || message.includes('R2') || message.includes('S3')) {
      return 'Failed to download backup from cloud storage.';
    }
    if (message.includes('timeout') || message.includes('Timeout')) {
      return 'Restore operation timed out. The backup may be too large.';
    }
    return 'Restore failed. Please try again or contact support.';
  }

  private async runPsqlRestore(databaseUrl: string, sqlData: Buffer): Promise<{ duration: number }> {
    return new Promise((resolve, reject) => {
      const startTime = Date.now();
      const errorChunks: string[] = [];

      this.log('RESTORE_PSQL', 'Starting psql restore process...');

      const psql = spawn('psql', [databaseUrl], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const timeoutId = setTimeout(() => {
        this.logError('RESTORE_PSQL', `Timeout after ${PG_DUMP_TIMEOUT_MS / 1000} seconds`);
        psql.kill('SIGTERM');
        reject(new Error(`psql restore timed out after ${PG_DUMP_TIMEOUT_MS / 1000} seconds`));
      }, PG_DUMP_TIMEOUT_MS);

      psql.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        if (!text.includes('NOTICE:') && !text.includes('already exists')) {
          errorChunks.push(text);
        }
      });

      psql.on('close', (code) => {
        clearTimeout(timeoutId);
        const duration = Date.now() - startTime;

        if (code === 0) {
          this.log('RESTORE_PSQL', `Completed successfully in ${(duration / 1000).toFixed(1)}s`);
          resolve({ duration });
        } else {
          const criticalErrors = errorChunks.filter(e => 
            e.includes('ERROR') || e.includes('FATAL')
          );
          
          if (criticalErrors.length === 0) {
            this.log('RESTORE_PSQL', `Completed with warnings in ${(duration / 1000).toFixed(1)}s`);
            resolve({ duration });
          } else {
            const errorMsg = criticalErrors.join('\n') || `psql exited with code ${code}`;
            this.logError('RESTORE_PSQL', `Failed with exit code ${code}`, errorMsg);
            reject(new Error(`psql restore failed: ${errorMsg}`));
          }
        }
      });

      psql.on('error', (error) => {
        clearTimeout(timeoutId);
        this.logError('RESTORE_PSQL', 'Process error', error);
        reject(new Error(`psql process error: ${error.message}`));
      });

      psql.stdin.write(sqlData);
      psql.stdin.end();
    });
  }
}

export const databaseBackupService = new DatabaseBackupService();
