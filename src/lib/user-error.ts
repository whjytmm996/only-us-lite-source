/** 把底层存储/运行时错误翻成人话；原始错误只进诊断，不直接甩给用户。 */
export function friendlyStorageError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '')
  if (/IndexedDB|IDBDatabase|InvalidStateError|transaction|QuotaExceeded|closing|closed|数据库|存储/i.test(raw)) {
    return '本地存储暂时不可用，片源没保存成功。点「刷新重试」重新打开页面即可继续。'
  }
  return fallback
}
