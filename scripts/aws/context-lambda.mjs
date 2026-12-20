// AWS Context API — Lambda backing the AwsContextAdapter REST surface.
//
// Governed metrics are DERIVED from backing data (the "lastro"), never static:
//   Liquidez_Imediata_D0            = sum(accounts where settlement == "D+0")
//   Saldo_Goodwill_Anual            = tier.goodwill_budget_annual_usd
//                                   - sum(ledger goodwill_debit this year)
//   Cota_MoneyCantBuy_Disponivel    = tier.annual_mcb_quota
//                                   - count(ledger exclusive_reservation this year)
// Executed ops write back via POST /ledger — debits update account balances,
// so the semantic layer always reflects real post-operation state.
//
// Routes (HTTP API proxy):
//   GET  /profiles/{personaId}                                  → PersonaProfile (derived metrics)
//   POST /profiles/{personaId}/memory  {note}                   → append long-term memory
//   GET  /ontology/{oid}/entities/{e}/metrics/{m}?persona={id}  → GovernedMetric (derived)
//   GET  /edges/{src}                                           → relationship rows
//   GET  /ledger/{personaId}                                    → statement entries (extrato)
//   POST /ledger  {persona_id,kind,amount_usd?,op_id,detail}    → record op + apply debit
//
// Reads/writes DynamoDB (PAY_PER_REQUEST, free tier). Region: us-east-1.
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";

const ddb = new DynamoDBClient({ region: process.env.AWS_REGION_OVERRIDE ?? "us-east-1" });
const PERSONAS = process.env.PERSONAS_TABLE ?? "meridian-personas";
const EDGES = process.env.EDGES_TABLE ?? "meridian-context-edges";
const LEDGER = process.env.LEDGER_TABLE ?? "meridian-ledger";
const ACCOUNTS = process.env.ACCOUNTS_TABLE ?? "meridian-accounts";

// Ops that move D+0 cash — their write-back debits a same-day account.
const D0_DEBIT_KINDS = new Set(["fx_debit", "transfer_debit"]);

const json = (status, body) => ({
  statusCode: status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function getPersonaDoc(personaId) {
  const r = await ddb.send(
    new GetItemCommand({ TableName: PERSONAS, Key: { persona_id: { S: personaId } } }),
  );
  return r.Item?.doc?.S ? JSON.parse(r.Item.doc.S) : null;
}

async function getAccounts(personaId, institution) {
  const r = await ddb.send(
    new QueryCommand({
      TableName: ACCOUNTS,
      KeyConditionExpression: "persona_id = :p",
      ExpressionAttributeValues: { ":p": { S: personaId } },
    }),
  );
  const items = (r.Items ?? []).map((i) => ({
    account_id: i.account_id.S,
    label: i.label?.S,
    balance_usd: Number(i.balance_usd.N),
    settlement: i.settlement.S,
  }));
  // Registo-scoped lookups read only the institution's own accounts — the
  // row's `label` carries the institution_ref of the owning registo.
  return institution ? items.filter((a) => a.label === institution) : items;
}

async function getLedger(personaId) {
  const r = await ddb.send(
    new QueryCommand({
      TableName: LEDGER,
      KeyConditionExpression: "persona_id = :p",
      ExpressionAttributeValues: { ":p": { S: personaId } },
    }),
  );
  return (r.Items ?? []).map((i) => ({
    entry_id: i.entry_id.S,
    kind: i.kind.S,
    amount_usd: i.amount_usd?.N ? Number(i.amount_usd.N) : 0,
    detail: i.detail?.S,
    ts: i.ts?.S,
  }));
}

// Derived governed metrics — the ontology's `derivation` clauses evaluated
// against real backing data. The semantic layer's value: metrics CORRELATE
// columns and tables — Liquidez_Imediata_D0 spans account columns
// (settlement × balance), the rest join meridian-personas × meridian-ledger
// (budgets, limits and itineraries against executed operations).
export async function deriveMetrics(personaId, doc, institution) {
  const year = new Date().getUTCFullYear();
  const today = new Date().toISOString().slice(0, 10);
  const [accounts, ledger] = await Promise.all([getAccounts(personaId, institution), getLedger(personaId)]);
  const ytd = ledger.filter((e) => (e.ts ?? "").startsWith(String(year)));
  const tier = doc?.private_tier ?? { annual_mcb_quota: 0, goodwill_budget_annual_usd: 0 };
  const asOf = new Date().toISOString();
  const d0 = accounts.filter((a) => a.settlement === "D+0").reduce((s, a) => s + a.balance_usd, 0);
  const total = accounts.reduce((s, a) => s + a.balance_usd, 0);
  return {
    // accounts.settlement × accounts.balance_usd — multi-column, accounts table.
    Liquidez_Imediata_D0: { value: d0, unit: "USD", as_of: asOf },
    // personas.private_tier × ledger.goodwill_debit — join across 2 tables.
    Saldo_Goodwill_Anual: {
      value: Math.max(
        0,
        tier.goodwill_budget_annual_usd -
          ytd.filter((e) => e.kind === "goodwill_debit").reduce((s, e) => s + e.amount_usd, 0),
      ),
      unit: "USD",
      as_of: asOf,
    },
    // personas.private_tier × ledger.exclusive_reservation — join across 2 tables.
    Cota_MoneyCantBuy_Disponivel: {
      value: Math.max(
        0,
        tier.annual_mcb_quota - ytd.filter((e) => e.kind === "exclusive_reservation").length,
      ),
      unit: "experiences",
      as_of: asOf,
    },
    // personas.fx_authority_limit_usd × ledger.fx_debit (YTD sum) — the alçada
    // consumed by executed FX ops this year, remaining capacity. 2-table join.
    Alcada_FX_Restante_YTD: {
      value: Math.max(
        0,
        (doc?.fx_authority_limit_usd ?? 0) -
          ytd.filter((e) => e.kind === "fx_debit").reduce((s, e) => s + e.amount_usd, 0),
      ),
      unit: "USD",
      as_of: asOf,
    },
    // personas.itinerary (future legs) × ledger.travel_insurance — trips still
    // uncovered by an issued policy. 2-table join, correlation across columns
    // (itinerary.date vs ledger.kind/ts).
    Viagens_Ativas_Sem_Cobertura: {
      value: Math.max(
        0,
        (doc?.itinerary ?? []).filter((l) => (l.date ?? "") >= today).length -
          ytd.filter((e) => e.kind === "travel_insurance").length,
      ),
      unit: "trips",
      as_of: asOf,
    },
    // accounts.settlement × accounts.balance_usd — share of instantly-liquid
    // wealth: D+0 over all settlement buckets. Multi-column derivation.
    Peso_Liquidez_Imediata_Pct: {
      value: total > 0 ? Math.round((d0 / total) * 1000) / 10 : 0,
      unit: "%",
      as_of: asOf,
    },
  };
}

export const handler = async (event) => {
  const path = event.rawPath ?? event.requestContext?.http?.path ?? "/";
  const method = event.requestContext?.http?.method ?? "GET";

  try {
    // POST /profiles/{personaId}/memory — long-term memory append.
    const pmem = path.match(/^\/profiles\/([^/]+)\/memory$/);
    if (method === "POST" && pmem) {
      const personaId = decodeURIComponent(pmem[1]);
      const body = JSON.parse(event.body ?? "{}");
      const note = typeof body.note === "string" ? body.note.slice(0, 2000) : null;
      if (!note) return json(400, { error: "note required" });
      const doc = await getPersonaDoc(personaId);
      if (!doc) return json(404, { error: "persona_not_found" });
      doc.memory = [...(doc.memory ?? []), { ts: new Date().toISOString(), note }].slice(-20);
      await ddb.send(new PutItemCommand({
        TableName: PERSONAS,
        Item: { persona_id: { S: personaId }, doc: { S: JSON.stringify(doc) } },
      }));
      return json(200, { persona_id: personaId, memory_count: doc.memory.length });
    }

    // POST /ledger — operation write-back: statement entry + balance control.
    // Debits (fx_debit, transfer_debit) atomically reduce a D+0 account.
    const pl = path.match(/^\/ledger$/);
    if (method === "POST" && pl) {
      const body = JSON.parse(event.body ?? "{}");
      const personaId = body.persona_id;
      const kind = body.kind;
      if (!personaId || !kind) return json(400, { error: "persona_id and kind required" });
      const amount = Number(body.amount_usd ?? 0);
      const ts = new Date().toISOString();
      const entryId = `${ts}#${body.op_id ?? "op"}`;
      await ddb.send(new PutItemCommand({
        TableName: LEDGER,
        Item: {
          persona_id: { S: personaId },
          entry_id: { S: entryId },
          kind: { S: kind },
          amount_usd: { N: String(amount) },
          detail: { S: String(body.detail ?? "") },
          ts: { S: ts },
        },
      }));
      let debited = null;
      if (D0_DEBIT_KINDS.has(kind) && amount > 0) {
        // Registo-scoped debit — under an institution the debit hits THAT
        // registo's D+0 account, never another registo's funds.
        const accounts = await getAccounts(personaId, body.institution);
        const acc = accounts.filter((a) => a.settlement === "D+0").sort((a, b) => b.balance_usd - a.balance_usd)[0];
        if (acc) {
          await ddb.send(new UpdateItemCommand({
            TableName: ACCOUNTS,
            Key: { persona_id: { S: personaId }, account_id: { S: acc.account_id } },
            UpdateExpression: "SET balance_usd = balance_usd - :amt",
            ConditionExpression: "balance_usd >= :amt",
            ExpressionAttributeValues: { ":amt": { N: String(amount) } },
          }));
          debited = { account_id: acc.account_id, amount_usd: amount };
        }
      }
      return json(200, { persona_id: personaId, entry_id: entryId, debited });
    }
    if (method !== "GET") return json(405, { error: "method_not_allowed" });

    // GET /profiles/{personaId}?institution={id} — persona doc with DERIVED
    // governed metrics (institution scopes the account legs of the joins).
    const pm = path.match(/^\/profiles\/([^/]+)$/);
    if (pm) {
      const personaId = decodeURIComponent(pm[1]);
      const institution = event.queryStringParameters?.institution;
      const doc = await getPersonaDoc(personaId);
      if (!doc) return json(404, { error: "persona_not_found" });
      doc.metrics = await deriveMetrics(personaId, doc, institution);
      return json(200, doc);
    }

    // GET /ontology/{oid}/entities/{e}/metrics/{m}?persona={id}&institution={id}
    const mm = path.match(/^\/ontology\/[^/]+\/entities\/[^/]+\/metrics\/([^/]+)$/);
    if (mm) {
      const personaId = event.queryStringParameters?.persona;
      if (!personaId) return json(400, { error: "persona query param required" });
      const institution = event.queryStringParameters?.institution;
      const doc = await getPersonaDoc(personaId);
      if (!doc) return json(404, { error: "persona_not_found" });
      const name = decodeURIComponent(mm[1]);
      const metric = (await deriveMetrics(personaId, doc, institution))[name];
      if (!metric) return json(404, { error: "metric_not_found", metric: name });
      return json(200, { name, ...metric });
    }

    // GET /edges/{src} — multi-hop relationship rows (context traversal)
    const em = path.match(/^\/edges\/([^/]+)$/);
    if (em) {
      const r = await ddb.send(
        new QueryCommand({
          TableName: EDGES,
          KeyConditionExpression: "src = :s",
          ExpressionAttributeValues: { ":s": { S: decodeURIComponent(em[1]) } },
        }),
      );
      return json(200, {
        src: decodeURIComponent(em[1]),
        edges: (r.Items ?? []).map((i) => ({
          rel: i.rel_target?.S,
          label: i.label?.S,
        })),
      });
    }

    // GET /ledger/{personaId} — the client's statement of executed ops.
    const lm = path.match(/^\/ledger\/([^/]+)$/);
    if (lm) {
      return json(200, { persona_id: decodeURIComponent(lm[1]), entries: await getLedger(decodeURIComponent(lm[1])) });
    }

    return json(404, { error: "not_found", path });
  } catch (err) {
    return json(500, { error: "context_backend_error", message: String(err?.message ?? err) });
  }
};
