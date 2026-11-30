// Node.js 22+. Set OOOBS_AUTH_TOKEN in the environment, then run node refresh.mjs.
// The repeatable export writes dist/clients.json.
import { mkdir, writeFile } from 'node:fs/promises';

const baseUrl = 'https://test.ooobs.ru/api/v3';
const sourceNames = ['crm', 'erp'];

function phone(raw) {
  const text = String(raw ?? '').trim();
  if (!/^(?:\+)?[0-9\s().-]+$/u.test(text)) return '';
  const digits = text.replace(/\D/g, '');
  if (digits.length === 10 && !text.startsWith('+')) return '+7' + digits;
  if (digits.length === 11 && /^[78]/.test(digits) && (!text.startsWith('+') || digits[0] === '7')) {
    return '+7' + digits.slice(1);
  }
  return '';
}

function email(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(text) ? text : '';
}

function contacts(phones, emails) {
  return [...new Set([
    ...phones.map(phone).filter(Boolean).map(value => 'phone:' + value),
    ...emails.map(email).filter(Boolean).map(value => 'email:' + value),
  ])];
}

function adapt(source, raw) {
  if (source === 'crm') {
    if (String(raw.status ?? '').trim().toLowerCase() === 'spam') return null;
    return {
      source, name: raw.name, time: raw.updated_at, amount: raw.amount,
      keys: contacts([raw.phone], [raw.email]),
    };
  }
  return {
    source, name: raw.full_name, time: raw.changed, amount: raw.balance,
    keys: contacts(raw.contacts?.phones ?? [], raw.contacts?.emails ?? []),
  };
}

class Components {
  constructor(size) {
    this.parent = Array.from({ length: size }, (_, index) => index);
    this.size = Array(size).fill(1);
  }

  find(index) {
    while (this.parent[index] !== index) {
      this.parent[index] = this.parent[this.parent[index]];
      index = this.parent[index];
    }
    return index;
  }

  connect(members) {
    for (const member of members.slice(1)) {
      let left = this.find(members[0]);
      let right = this.find(member);
      if (left === right) continue;
      if (this.size[left] < this.size[right]) [left, right] = [right, left];
      this.parent[right] = left;
      this.size[left] += this.size[right];
    }
  }
}

function comparableName(name) {
  return String(name ?? '').toLowerCase().normalize('NFKC').replaceAll('ё', 'е')
    .replace(/\([^)]*\)/g, '').match(/[\p{L}\p{N}]+/gu)?.sort().join(' ') ?? '';
}

function detectShared(records, byContact) {
  const preliminary = new Components(records.length);
  for (const members of byContact.values()) {
    if (members.length < 3) preliminary.connect(members);
  }

  const shared = new Set();
  for (const [key, members] of byContact) {
    if (members.length < 3) continue;
    const evidence = new Components(members.length);
    const byRoot = new Map();
    const byName = new Map();
    for (const [index, member] of members.entries()) {
      const root = preliminary.find(member);
      const name = comparableName(records[member].name);
      if (byRoot.has(root)) evidence.connect([index, byRoot.get(root)]);
      else byRoot.set(root, index);
      if (name) {
        if (byName.has(name)) evidence.connect([index, byName.get(name)]);
        else byName.set(name, index);
      }
    }
    const identities = new Set(members.map((_, index) => evidence.find(index)));
    if (identities.size >= 3) shared.add(key);
  }
  return shared;
}

function merge(input) {
  const records = sourceNames.flatMap(source => input[source].map(raw => adapt(source, raw)))
    .filter(record => record?.keys.length);
  const byContact = new Map();
  for (const [index, record] of records.entries()) {
    for (const key of record.keys) {
      if (!byContact.has(key)) byContact.set(key, []);
      byContact.get(key).push(index);
    }
  }

  const shared = detectShared(records, byContact);
  const components = new Components(records.length);
  for (const [key, members] of byContact) {
    if (!shared.has(key)) components.connect(members);
  }

  const groups = new Map();
  for (const [index, record] of records.entries()) {
    const root = components.find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(record);
  }

  const clients = Array.from(groups.values(), group => {
    const latest = group.reduce((best, candidate) =>
      Date.parse(candidate.time) > Date.parse(best.time) ? candidate : best);
    const keys = [...new Set(group.flatMap(record => record.keys))].filter(key => !shared.has(key));
    const cents = group.reduce((total, record) => total + Math.round(Number(record.amount) * 100), 0);
    if (!Number.isSafeInteger(cents)) throw new Error('Invalid monetary amount');
    return {
      name: latest.name,
      phones: keys.filter(key => key.startsWith('phone:')).map(key => key.slice(6)).sort(),
      emails: keys.filter(key => key.startsWith('email:')).map(key => key.slice(6)).sort(),
      amount: cents / 100,
      sources: [...new Set(group.map(record => record.source))].sort(),
    };
  }).filter(client => client.amount >= 200);

  return {
    clients,
    stats: {
      crm_fetched: input.crm.length,
      erp_fetched: input.erp.length,
      records_dropped: input.crm.length + input.erp.length - records.length,
      duplicates_merged: records.length - groups.size,
      unique_clients: clients.length,
    },
  };
}

async function fetchSource(source, token) {
  async function fetchPage(page) {
    const response = await fetch(baseUrl + '/' + source + '?page=' + page, {
      headers: { 'X-Auth-Token': token },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(source + ' page ' + page + ': HTTP ' + response.status);
    const payload = await response.json();
    if (payload.page !== page || !Array.isArray(payload.items)) {
      throw new Error(source + ' page ' + page + ': invalid response');
    }
    return payload;
  }

  const first = await fetchPage(1);
  if (!Number.isInteger(first.total_pages) || first.total_pages < 1) {
    throw new Error(source + ': invalid page count');
  }
  const remaining = await Promise.all(Array.from(
    { length: first.total_pages - 1 }, (_, index) => fetchPage(index + 2),
  ));
  const records = [first, ...remaining].flatMap(page => {
    if (page.total_pages !== first.total_pages || page.total !== first.total) {
      throw new Error(source + ': the source changed during pagination');
    }
    return page.items;
  });
  if (records.length !== first.total) throw new Error(source + ': record count mismatch');
  return records;
}

const token = process.env.OOOBS_AUTH_TOKEN;
if (!token) throw new Error('Set OOOBS_AUTH_TOKEN before running the export.');
const entries = await Promise.all(sourceNames.map(async source => [source, await fetchSource(source, token)]));
const data = merge(Object.fromEntries(entries));
await mkdir(new URL('./dist/', import.meta.url), { recursive: true });
await writeFile(new URL('./dist/clients.json', import.meta.url), JSON.stringify(data, null, 2) + '\n');
console.log(data.stats);
