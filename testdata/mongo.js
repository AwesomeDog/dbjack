// MongoDB sample data: database shop (+ logs). Runs once in mongosh on first start.
const shop = db.getSiblingDB("shop");
const names = ["Ada", "Grace", "Linus", "Alan", "Margaret", "Ken", "Barbara", "Dennis"];
const cities = ["Shenzhen", "Beijing", "Berlin", "London"];
const day = (n) => new Date(Date.UTC(2026, 0, 1) + n * 3600 * 1000);

shop.users.insertMany(Array.from({ length: 1000 }, (_, i) => {
  const n = i + 1;
  const doc = {
    _id: n,
    email: `user${n}@example.com`,
    name: `${names[n % 8]} #${n}`,
    active: n % 5 !== 0,
    tags: ["beta", "vip", "newsletter"].slice(0, n % 4),
    address: { city: cities[n % 4], zip: String(518000 + n), geo: { lat: 22.5 + n / 1000, lng: 114 + n / 1000 } },
    score: NumberLong(String(9007199254740000 + n)), // some values beyond 2^53
    balance: NumberDecimal((n * 3.17).toFixed(2)),
    uid: UUID(),
    createdAt: day(n * 7),
  };
  if (n % 10 === 0) doc.avatar = BinData(0, "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==");
  return doc;
}));
shop.users.createIndex({ email: 1 }, { unique: true });

// 50k orders for paging and export.
for (let b = 0; b < 50; b++) {
  shop.orders.insertMany(Array.from({ length: 1000 }, (_, i) => {
    const n = b * 1000 + i + 1;
    return {
      userId: 1 + (n % 1000),
      status: ["paid", "shipped", "pending", "refunded"][n % 4],
      total: Math.round(((n * 7.31) % 1000) * 100) / 100,
      items: Array.from({ length: 1 + (n % 3) }, (_, k) => ({ sku: `SKU-${10000 + ((n + k) % 200)}`, qty: 1 + k })),
      createdAt: day(n / 12),
    };
  }));
}
shop.orders.createIndex({ status: 1, createdAt: -1 });
shop.orders.createIndex({ userId: 1 });

// Heterogeneous documents: fields differ between documents.
shop.events.insertMany(Array.from({ length: 2000 }, (_, i) => {
  const kind = ["page_view", "click", "purchase", "signup"][i % 4];
  const doc = { type: kind, userId: 1 + (i % 1000), at: day(i) };
  if (kind === "page_view") doc.page = { path: `/p/${i % 50}`, ref: i % 3 ? "google" : null };
  if (kind === "click") doc.target = `button-${i % 7}`;
  if (kind === "purchase") Object.assign(doc, { orderId: i, amount: NumberDecimal("19.99") });
  if (kind === "signup") doc.utm = { source: "newsletter", campaign: `c${i % 5}` };
  return doc;
}));

shop.createView("active_users", "users", [{ $match: { active: true } }, { $project: { email: 1, name: 1 } }]);

const logs = db.getSiblingDB("logs");
logs.createCollection("requests", { capped: true, size: 1 << 20 });
logs.requests.insertMany(Array.from({ length: 300 }, (_, i) => ({ method: i % 5 ? "GET" : "POST", path: `/api/${i % 9}`, ms: (i * 37) % 900, at: day(i) })));
