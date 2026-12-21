export type SettlementItem = { merchantId: string; amount: string; asset: string };

export function createSettlementClient(baseUrl: string, fetchImpl: typeof fetch = fetch) {
  const post = async (path: string, body: unknown) => {
    const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Settlement engine returned ${response.status}`);
    }
    return payload;
  };

  return {
    createSingle: (item: SettlementItem) => post('/api/settlements', item),
    createBulk: (items: SettlementItem[]) => post('/api/settlements/bulk', { items }),
  };
}
