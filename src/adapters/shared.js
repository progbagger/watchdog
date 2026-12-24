export function outcome(error) {
  const message = typeof error === "string" ? error : error?.message;
  const marker = JSON.stringify([error?.type, error?.codexErrorInfo, message]);
  const limited = error?.status === 429 ||
    /rate.?limit|usage.?limit|quota|too many requests|spend.?limit|insufficient.?credit|\b429\b/i.test(marker);
  return { status: limited ? "waiting" : "failed", message: message || "Агент не завершил запуск." };
}

export const interrupted = { status: "interrupted", message: "Запуск прерван." };
