// lib/data-management/cache-reset.ts
// 备份导入、本地保险箱恢复、云备份恢复或模块清理直接修改底层存储后，
// 统一清理各业务模块的内存缓存（并取消挂起的延迟落盘），避免未重启前读到旧数据或反写覆盖。

import { invalidateApiLogsCache } from "../api-log-store";
import { invalidateStickerCaches } from "../custom-sticker-storage";
import { invalidatePalaceConfigCache } from "../memory-palace/config";
import { invalidatePalaceDbCache } from "../memory-palace/db";
import { invalidatePresetsRuntimeCache } from "../settings-storage";
import { invalidateThemeAssetCache } from "../theme-storage";

export function invalidateRuntimeCachesAfterDataChange(): void {
  invalidateApiLogsCache();
  invalidateStickerCaches();
  invalidateThemeAssetCache();
  invalidatePresetsRuntimeCache();
  invalidatePalaceConfigCache();
  invalidatePalaceDbCache();
}
