// options 页：密钥与配置读写 chrome.storage.local。零遥测，密钥不出本机（发请求时才用）。

const FIELDS = [
  'deepseekKey',
  'deepseekModel',
  'dashscopeKey',
  'asrModel',
  'asrMode',
  'relayUrl',
  'relaySecret',
  'dailyBudgetCny',
  'glossary',
] as const

type FieldId = (typeof FIELDS)[number]

function el(id: FieldId): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
}

async function load(): Promise<void> {
  const stored = await chrome.storage.local.get(FIELDS as unknown as string[])
  for (const id of FIELDS) {
    if (stored[id] != null) el(id).value = String(stored[id])
  }
}

async function save(): Promise<void> {
  const data: Record<string, string> = {}
  for (const id of FIELDS) data[id] = el(id).value.trim()
  await chrome.storage.local.set(data)
  const status = document.getElementById('status')!
  status.textContent = '已保存 ✓'
  setTimeout(() => (status.textContent = ''), 2000)
}

document.getElementById('save')!.addEventListener('click', () => void save())
void load()
