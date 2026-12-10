import { MILVUS_CLIENT_ID } from '@/consts';

export const downloadCollectionBackup = async (requestUrl: string, fallbackName: string, extraHeaders: Record<string, string> = {}) => {
  const picker = (window as any).showSaveFilePicker;
  const handle = picker ? await picker({
    suggestedName: fallbackName,
    types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
  }) : undefined;
  const clientId = window.localStorage.getItem(MILVUS_CLIENT_ID) || '';
  const response = await fetch(requestUrl, {
    headers: { [MILVUS_CLIENT_ID]: clientId, ...extraHeaders },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new Error(body?.message || body?.error || `Backup download failed (HTTP ${response.status}).`);
  }
  const disposition = response.headers.get('content-disposition') || '';
  const encodedName = disposition.match(/filename*=UTF-8''([^;]+)/i)?.[1];
  const quotedName = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  const fileName = encodedName
    ? decodeURIComponent(encodedName)
    : quotedName || fallbackName;
  if (handle && response.body) {
    const writable = await handle.createWritable();
    await response.body.pipeTo(writable);
    return;
  }
  const blob = await response.blob();
  const link = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  link.href = objectUrl;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(objectUrl);
};
