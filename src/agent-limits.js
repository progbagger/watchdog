function sameAccount(a, b) {
  if (a.accountId && b.accountId && a.accountId !== b.accountId) return false;
  if (a.userId && b.userId) return a.userId === b.userId && Boolean(a.accountId && b.accountId);
  return Boolean(a.accountId && b.accountId && a.email && b.email &&
    a.email.trim().toLowerCase() === b.email.trim().toLowerCase());
}

function accountCards(accounts) {
  const unique = [];
  for (const account of accounts) {
    const index = unique.findIndex(other => sameAccount(other, account));
    if (index === -1) unique.push(account);
    else {
      const previous = unique[index];
      const preferred = !previous.windows.length && account.windows.length ? account : previous;
      unique[index] = {
        ...preferred, id: previous.id, label: previous.label || preferred.label,
        adapterIds: [...new Set([...previous.adapterIds, ...account.adapterIds])],
      };
    }
  }
  const labels = unique.map(account => account.label?.trim() || account.email || "аккаунт");
  return unique.map(({ id, email, windows, reason, adapterIds }, index) => {
    const label = labels[index];
    return {
      id,
      label: labels.indexOf(label) === labels.lastIndexOf(label) ? label : `${email || label} · ${index + 1}`,
      windows,
      reason,
      adapterIds,
    };
  });
}

export function createLimitsReader(sources) {
  let cached;
  let expiresAt = 0;
  let pending;

  return async function readLimits() {
    if (Date.now() < expiresAt) return cached;
    pending ??= Promise.all(sources.map(async ({ id, label, readers }) => {
      const results = await Promise.allSettled(Object.entries(readers).map(async ([adapterId, read]) => {
        const accounts = await read();
        return accounts.map(account => ({ ...account, adapterIds: [adapterId] }));
      }));
      const accounts = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
      return { id, label, accounts: accountCards(accounts) };
    })).then(agents => {
      cached = { agents };
      expiresAt = Date.now() + 45_000;
      return cached;
    }).finally(() => { pending = null; });
    return pending;
  };
}
