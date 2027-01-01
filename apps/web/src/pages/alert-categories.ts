import type { AlertCode, AlertSeverity } from '@eku-pi/shared';

const NOTIFICATION_CATEGORIES: Record<AlertCode, string> = {
  QQ_AUTH_FAILED: '连接',
  QQ_WS_FATAL_CLOSE: '连接',
  QQ_WS_SESSION_RESET: '连接',
  QQ_UNREACHABLE: '连接',
  QQ_MEMBER_EVENTS_REFUSED: '连接',
  QQ_EVENT_FAILED: '连接',
  ENV_KEY_MISSING: '凭证缺失',
  PROVIDER_AUTH_FAILED: '凭证缺失',
  MODEL_DEPRECATED: '模型不可用',
  MODEL_DENIED: '模型不可用',
  MODEL_REFUSED_PICTURE: '模型服务',
  PROVIDER_ENDPOINT_NOT_FOUND: '模型服务',
  PROVIDER_BILLING_FAILED: '模型服务',
  PROVIDER_REQUEST_FAILED: '模型服务',
  PROVIDER_ADDED: '模型服务',
  PROVIDER_SYNC_FAILED: '模型服务',
  MODEL_STEP_UNUSABLE: '模型服务',
  GOOGLE_SEARCH_REFUSED: '模型服务',
  ALL_FALLBACK_STEPS_FAILED: '调用失败',
  GATEWAY_TURN_FAILED: '调用失败',
  GATEWAY_BATCH_FAILED: '调用失败',
  GATEWAY_CURSOR_CONFLICT: '消息投递',
  GATEWAY_RETRY_EXPIRED: '消息投递',
  GATEWAY_RECOVERY_FAILED: '消息投递',
  GATEWAY_STEER_FAILED: '消息投递',
  AT_ONLY_GROUP_DETECTED: '消息投递',
  JUDGMENT_UNAVAILABLE: '发言判断',
  JUDGMENT_LOG_FAILED: '发言判断',
  GATEWAY_JUDGMENT_FAILED: '发言判断',
  GATEWAY_PRE_REPLY_FAILED: '发言判断',
  GATEWAY_JUDGMENT_CONFIG_INVALID: '角色配置',
  GATEWAY_PERSONA_ALIASES_INVALID: '角色配置',
  SANDBOX_ISOLATION_UNAVAILABLE: '沙盒',
  SANDBOX_MEMORY_LOW: '沙盒',
  SANDBOX_VERSION: '沙盒',
  PI_EXTENSION_ERROR: '运行异常',
  COMPACTION_FAILED: '上下文压缩',
  MEMORY_EXTRACTION_FAILED: '记忆',
  MEMORY_POSITION_FAILED: '记忆',
  MEMORY_EXTRACT_UNCONFIGURED: '记忆',
  MEMORY_BATCH_SKIPPED: '记忆',
  MEMORY_COMPACT_FAILED: '记忆',
  MEMORY_CANDIDATES_FAILED: '记忆',
  MEMORY_RECALL_UNCONFIGURED: '记忆',
  MEMORY_RECALL_FAILED: '记忆',
  MEDIA_FFMPEG_UNAVAILABLE: '媒体',
  MEDIA_DESCRIBE_UNAVAILABLE: '媒体',
  MEDIA_CACHE_OVER_CAP: '媒体',
  BILIBILI_BLOCKED: 'B 站',
  BILIBILI_LOGIN_EXPIRED: 'B 站',
  YTDLP_UNAVAILABLE: 'B 站',
  WAKEUP_MISSED: '定时唤醒',
  UPDATE_AVAILABLE: '更新',
};

export function formatNotificationCategory(code: AlertCode): string {
  return NOTIFICATION_CATEGORIES[code];
}

/** The dot in front of a notification, with the severity spelled out for screen readers. */
export function severityMark(severity: AlertSeverity): {
  tone: 'destructive' | 'warning' | 'info';
  label: string;
} {
  if (severity === 'error') return { tone: 'destructive', label: '错误' };
  if (severity === 'warn') return { tone: 'warning', label: '警告' };
  return { tone: 'info', label: '提示' };
}
