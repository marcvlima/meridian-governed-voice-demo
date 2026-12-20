// Meridian ops Lambda — the business ops + governed context WRITES exposed as
// MCP tools on the AgentCore Gateway. Cedar policies authorize each tools/call
// BEFORE this handler runs (ENFORCE) — every context write rides inside a
// governed invocation, never a direct client→store call.
//
// Write-back contract: an executed op records its ledger entries itself and
// mirrors them to the source the AWS Context service reads — the JSONL files
// under s3://meridian-context-demo-*/jsonl/ (Glue tables). DynamoDB stays a
// hot mirror for the verify Lambda + demo panels; the JSONL on S3 is the
// canonical context source. Response carries `ledger_entries_written` so the
// orchestrator can audit the write trail.
//
// Write-only tools (no business side effect):
//   recordPolicyDenial  — a DENIED op never executed; this governed write
//     records the attempt in the ledger (kind=policy_denial).
//   recordClientMemory  — append a client-stated note to persona long-term
//     memory (doc.memory) and mirror the personas source.
import {
  DynamoDBClient,
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

const ddb = new DynamoDBClient({ region: process.env.AWS_REGION_OVERRIDE ?? "us-east-1" });
const s3 = new S3Client({ region: process.env.AWS_REGION_OVERRIDE ?? "us-east-1" });

const PERSONAS = process.env.PERSONAS_TABLE ?? "meridian-personas";
const ACCOUNTS = process.env.ACCOUNTS_TABLE ?? "meridian-accounts";
const LEDGER = process.env.LEDGER_TABLE ?? "meridian-ledger";
const BUCKET = process.env.CONTEXT_BUCKET ?? "meridian-context-demo-000000000000";

// Ops that move D+0 cash — their write-back debits a same-day account.
const D0_DEBIT_KINDS = new Set(["fx_debit", "transfer_debit"]);

// Per-institution alçada — the column context queries resolve for
// registo-scoped Alcada_FX (provisioned from bank.extract.json alcada_cambio).
const FX_AUTHORITY_BY_INSTITUTION = { "inst-meridian-bank": 250000 };

// Executed op → ledger entries written inside the governed invocation.
// Mirrors the orchestrator's former recordOpLedger mapping. [BR6.2]
function ledgerKindsFor(tool) {
  switch (tool) {
    case "fxQuoteExecute": return [{ kind: "fx_debit", withAmount: true }];
    case "transferBooking": return [{ kind: "transfer_debit", withAmount: false }];
    case "loungeBooking": return [{ kind: "benefit_lounge", withAmount: false }];
    case "exclusiveReservation":
      return [
        { kind: "exclusive_reservation", withAmount: false },
        { kind: "goodwill_debit", withAmount: true },
      ];
    case "travelNotice": return [{ kind: "travel_notice", withAmount: false }];
    case "travelInsurance": return [{ kind: "insurance_premium", withAmount: true }];
    case "flightBooking": return [{ kind: "flight_booking", withAmount: true }];
    case "cancelBooking": return [{ kind: "booking_cancellation", withAmount: false }];
    default: return [];
  }
}

async function writeLedgerEntry(personaId, { kind, amount_usd, op_id, detail, institution }) {
  const ts = new Date().toISOString();
  const entryId = `${ts}#${op_id ?? "op"}`;
  const row = {
    entry_id: entryId,
    persona_id: personaId,
    ts,
    kind,
    amount_usd: Number(amount_usd ?? 0),
    detail: String(detail ?? ""),
    op_id: op_id ?? "",
    institution: institution ?? "",
  };
  // Hot mirror — verify Lambda + demo panels.
  await ddb.send(new PutItemCommand({
    TableName: LEDGER,
    Item: {
      persona_id: { S: row.persona_id },
      entry_id: { S: row.entry_id },
      ts: { S: row.ts },
      kind: { S: row.kind },
      amount_usd: { N: String(row.amount_usd) },
      detail: { S: row.detail },
      op_id: { S: row.op_id },
      institution: { S: row.institution },
    },
  }));
  // Canonical context source — one JSONL file per write under the Glue
  // table prefix; AWS Context ExecuteSql unions the whole prefix.
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: `jsonl/meridian-ledger/wb-${op_id ?? ts}-${kind}.json`,
    Body: JSON.stringify(row) + "\n",
    ContentType: "application/json",
  }));
  return row;
}

async function debitD0(personaId, amount, institution) {
  if (!(amount > 0)) return null;
  const r = await ddb.send(new QueryCommand({
    TableName: ACCOUNTS,
    KeyConditionExpression: "persona_id = :p",
    ExpressionAttributeValues: { ":p": { S: personaId } },
  }));
  const items = (r.Items ?? []).map((i) => ({
    account_id: i.account_id.S,
    settlement: i.settlement?.S,
    label: i.label?.S,
    balance_usd: Number(i.balance_usd?.N ?? 0),
  }));
  const scoped = institution ? items.filter((a) => a.label === institution) : items;
  const acc = scoped.filter((a) => a.settlement === "D+0")
    .sort((a, b) => b.balance_usd - a.balance_usd)[0];
  if (!acc) return null;
  await ddb.send(new UpdateItemCommand({
    TableName: ACCOUNTS,
    Key: { persona_id: { S: personaId }, account_id: { S: acc.account_id } },
    UpdateExpression: "SET balance_usd = balance_usd - :amt",
    ConditionExpression: "balance_usd >= :amt",
    ExpressionAttributeValues: { ":amt": { N: String(amount) } },
  }));
  await mirrorAccounts();
  return { account_id: acc.account_id, amount_usd: amount };
}

/** Rewrite the flattened accounts source — the context's canonical view. */
async function mirrorAccounts() {
  const r = await ddb.send(new ScanCommand({ TableName: ACCOUNTS }));
  const rows = (r.Items ?? []).map((i) => ({
    persona_id: i.persona_id?.S,
    account_id: i.account_id?.S,
    label: i.label?.S ?? null,
    settlement: i.settlement?.S ?? null,
    balance_usd: Number(i.balance_usd?.N ?? 0),
    currency: i.currency?.S ?? "USD",
    fx_authority_limit_usd: FX_AUTHORITY_BY_INSTITUTION[i.label?.S] ?? 0,
  }));
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: "jsonl/meridian-accounts/latest.json",
    Body: rows.map((x) => JSON.stringify(x)).join("\n") + "\n",
    ContentType: "application/json",
  }));
}

/** Rewrite the flattened personas source (memory writes land here). */
async function mirrorPersonas() {
  const r = await ddb.send(new ScanCommand({ TableName: PERSONAS }));
  const today = new Date().toISOString().slice(0, 10);
  const rows = (r.Items ?? []).map((i) => {
    const doc = JSON.parse(i.doc?.S ?? "{}");
    const tier = doc.private_tier ?? {};
    const future = (doc.itinerary ?? []).filter((l) => (l.date ?? "") >= today).length;
    return {
      persona_id: i.persona_id?.S,
      display_name: doc.display_name ?? null,
      alias: doc.alias ?? null,
      requires_alias: Boolean(doc.requires_alias),
      segment: doc.segment ?? null,
      preferred_language: doc.preferences?.language ?? null,
      fx_authority_limit_usd: doc.fx_authority_limit_usd ?? 0,
      private_tier: tier.tier_id ?? null,
      annual_mcb_quota: tier.annual_mcb_quota ?? 0,
      goodwill_budget_annual_usd: tier.goodwill_budget_annual_usd ?? 0,
      future_trip_count: future,
      doc: i.doc?.S ?? "{}",
    };
  });
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: "jsonl/meridian-personas/latest.json",
    Body: rows.map((x) => JSON.stringify(x)).join("\n") + "\n",
    ContentType: "application/json",
  }));
}

export const handler = async (event) => {
  // AgentCore gateway → Lambda target receives ONLY the tool arguments —
  // the caller injects `op_kind` to disambiguate which tool fired.
  const tool = event.op_kind ?? "";
  const args = event;
  const opId = event.op_id ?? `gw-${Date.now().toString(36)}`;
  const receipt_id = `RCP-${opId}`;

  /** Write-back for an executed business op — inside the governed hop. */
  const writeBack = async (personaId, extraDetail = "") => {
    const institution = args.institution ?? null;
    const rules = (args.authorized_by ?? "");
    const detail =
      `${tool} — ${args.detected_intent ?? ""}` +
      (rules ? ` — authorized by ${rules}` : "") +
      extraDetail;
    const written = [];
    for (const { kind, withAmount } of ledgerKindsFor(tool)) {
      const row = await writeLedgerEntry(personaId, {
        kind,
        amount_usd: withAmount ? args.amount_usd : 0,
        op_id: `run-${opId}-${kind}`,
        detail,
        institution,
      });
      if (D0_DEBIT_KINDS.has(kind)) {
        row.debited = await debitD0(personaId, Number(args.amount_usd ?? 0), institution);
      }
      written.push({ kind: row.kind, op_id: row.op_id, entry_id: row.entry_id });
    }
    return written;
  };

  switch (tool) {
    case "travelNotice": {
      const written = await writeBack(args.persona_id);
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Travel notice registered — card limit released for itinerary`,
        payload: { itinerary: args.itinerary ?? args.destination ?? null, notice: true },
        ledger_entries_written: written,
      };
    }
    case "loungeBooking": {
      const written = await writeBack(args.persona_id);
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Lounge booked for alias '${args.alias}' — ${args.partner ?? "partner lounge"}`,
        payload: { partner: args.partner, alias: args.alias, medical_alerts: args.medical_alerts ?? [] },
        ledger_entries_written: written,
      };
    }
    case "transferBooking": {
      const written = await writeBack(args.persona_id);
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Transfer booked for alias '${args.alias}' — ${args.details ?? args.partner ?? "ground transfer"}`,
        payload: { partner: args.partner, alias: args.alias, details: args.details },
        ledger_entries_written: written,
      };
    }
    case "fxQuoteExecute": {
      const written = await writeBack(args.persona_id);
      const amount = args.amount_usd ?? 0;
      const pair = args.currency_pair ?? "USD/EUR";
      const rate = 0.92;
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `FX executed: ${pair} ${amount} USD @ ${rate}`,
        payload: { currency_pair: pair, amount_usd: amount, rate, counter_amount: amount * rate },
        ledger_entries_written: written,
      };
    }
    case "travelInsurance": {
      const written = await writeBack(args.persona_id);
      const window = args.coverage_start_date && args.coverage_end_date
        ? `${args.coverage_start_date} → ${args.coverage_end_date}`
        : args.duration_days
          ? `${args.duration_days} days from ${args.coverage_start_date ?? "departure"}`
          : args.details ?? "itinerary window";
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Travel insurance issued for alias '${args.alias}' — ${args.coverage_tier ?? "standard"} coverage for ${args.destination ?? "itinerary"}, ${window}`,
        payload: {
          insurer: args.partner ?? "Meridian Travel Shield",
          alias: args.alias,
          coverage_tier: args.coverage_tier ?? "standard",
          destination: args.destination,
          coverage_start_date: args.coverage_start_date,
          coverage_end_date: args.coverage_end_date,
          duration_days: args.duration_days,
          travelers: args.travelers ?? 1,
          companions: args.companions ?? [],
          details: args.details,
          premium_usd: args.amount_usd ?? 0,
          medical_alerts: args.medical_alerts ?? [],
        },
        ledger_entries_written: written,
      };
    }
    case "exclusiveReservation": {
      const written = await writeBack(args.persona_id);
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Exclusive experience reserved for alias '${args.alias}' — ${args.details ?? "money-can't-buy experience"}`,
        payload: {
          partner: args.partner,
          alias: args.alias,
          experience: args.details,
          goodwill_debited_usd: args.amount_usd ?? 0,
        },
        ledger_entries_written: written,
      };
    }
    case "flightBooking": {
      const written = await writeBack(args.persona_id);
      const route = `${args.origin ?? "?"} → ${args.destination ?? "?"}`;
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Flight reserved for alias '${args.alias}' — ${route}, dep ${args.departure_date ?? "?"}${args.return_date ? ` ret ${args.return_date}` : ""}, ${args.travelers ?? 1} traveler(s)${args.cabin_class ? ` · ${args.cabin_class}` : ""}`,
        payload: {
          route, departure_date: args.departure_date, return_date: args.return_date,
          travelers: args.travelers ?? 1, companions: args.companions ?? [],
          cabin_class: args.cabin_class ?? "business", alias: args.alias,
          medical_alerts: args.medical_alerts ?? [],
        },
        ledger_entries_written: written,
      };
    }
    case "cancelBooking": {
      const ref = args.booking_ref ?? args.ledger_op_id ?? args.receipt_id;
      if (!ref) {
        return { status: "error", error: "booking_ref, ledger_op_id or receipt_id required" };
      }
      // Idempotent — a repeat cancellation of the same booking returns the
      // original cancellation record instead of writing a second void. The
      // writeBack detail names the ref ("— voids <ref>"), so a prior
      // booking_cancellation entry carrying it means this already ran.
      const prior = await ddb.send(new QueryCommand({
        TableName: LEDGER,
        KeyConditionExpression: "persona_id = :p",
        ExpressionAttributeValues: { ":p": { S: args.persona_id } },
      }));
      const existing = (prior.Items ?? []).find(
        (i) => i.kind?.S === "booking_cancellation" && (i.detail?.S ?? "").includes(String(ref)),
      );
      if (existing) {
        return {
          op_id: opId, kind: tool, status: "executed", receipt_id,
          summary: `Booking ${ref} already cancelled — ${existing.entry_id?.S}`,
          payload: {
            cancelled_booking_ref: ref,
            already_cancelled: true,
            cancellation_entry_id: existing.entry_id?.S,
          },
          ledger_entries_written: [],
        };
      }
      const written = await writeBack(args.persona_id, ` — voids ${ref}`);
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Booking ${ref} cancelled for persona ${args.persona_id}`,
        payload: {
          booking_ref: ref,
          cancelled_booking_ref: ref,
          cancelled: true,
        },
        ledger_entries_written: written,
      };
    }
    // ── Governed context writes — no business effect, ledger/memory only ──
    case "recordPolicyDenial": {
      const row = await writeLedgerEntry(args.persona_id, {
        kind: "policy_denial",
        amount_usd: 0,
        op_id: args.denial_op_id ?? `run-${opId}-policy_denial`,
        detail: args.detail ?? "",
        institution: args.institution ?? null,
      });
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: "Policy denial recorded in client ledger",
        payload: { recorded: true, kind: "policy_denial" },
        ledger_entries_written: [{ kind: row.kind, op_id: row.op_id, entry_id: row.entry_id }],
      };
    }
    case "recordClientMemory": {
      const personaId = args.persona_id;
      const note = String(args.note ?? "").slice(0, 500);
      if (!personaId || !note) return { status: "error", error: "persona_id and note required" };
      const cur = await ddb.send(new GetItemCommand({
        TableName: PERSONAS, Key: { persona_id: { S: personaId } },
      }));
      const doc = JSON.parse(cur.Item?.doc?.S ?? "{}");
      doc.memory = [...(doc.memory ?? []), { ts: new Date().toISOString(), note }].slice(-20);
      await ddb.send(new PutItemCommand({
        TableName: PERSONAS,
        Item: { ...cur.Item, persona_id: { S: personaId }, doc: { S: JSON.stringify(doc) } },
      }));
      await mirrorPersonas();
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Client memory recorded (${doc.memory.length} notes)`,
        payload: { persona_id: personaId, memory_count: doc.memory.length },
      };
    }
    case "resetLedger": {
      // Governed reset — wipes the persona's ledger in BOTH stores and
      // regenerates the canonical JSONL source from what remains. [demo]
      const personaId = args.persona_id;
      if (!personaId) return { status: "error", error: "persona_id required" };
      let deleted = 0;
      let lastKey;
      do {
        const r = await ddb.send(new QueryCommand({
          TableName: LEDGER,
          KeyConditionExpression: "persona_id = :p",
          ExpressionAttributeValues: { ":p": { S: personaId } },
          ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
        }));
        for (const it of r.Items ?? []) {
          await ddb.send(new DeleteItemCommand({
            TableName: LEDGER,
            Key: { persona_id: it.persona_id, entry_id: it.entry_id },
          }));
          deleted++;
        }
        lastKey = r.LastEvaluatedKey;
      } while (lastKey);
      // Regenerate the canonical JSONL source from remaining rows.
      const prefix = "jsonl/meridian-ledger/";
      const keys = [];
      let tok;
      do {
        const lr = await s3.send(new ListObjectsV2Command({
          Bucket: BUCKET, Prefix: prefix, ...(tok ? { ContinuationToken: tok } : {}),
        }));
        for (const o of lr.Contents ?? []) keys.push(o.Key);
        tok = lr.NextContinuationToken;
      } while (tok);
      if (keys.length) {
        await s3.send(new DeleteObjectsCommand({
          Bucket: BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })) },
        }));
      }
      const rest = await ddb.send(new ScanCommand({ TableName: LEDGER }));
      const body = (rest.Items ?? []).map((i) => JSON.stringify({
        entry_id: i.entry_id?.S, persona_id: i.persona_id?.S, ts: i.ts?.S,
        kind: i.kind?.S, amount_usd: Number(i.amount_usd?.N ?? 0),
        detail: i.detail?.S ?? "", op_id: i.op_id?.S ?? "",
        institution: i.institution?.S ?? "",
      })).join("\n");
      await s3.send(new PutObjectCommand({
        Bucket: BUCKET,
        Key: "jsonl/meridian-ledger/latest.json",
        Body: body ? body + "\n" : "",
        ContentType: "application/json",
      }));
      return {
        op_id: opId, kind: tool, status: "executed", receipt_id,
        summary: `Ledger reset for ${personaId} — ${deleted} entries removed`,
        payload: { persona_id: personaId, deleted },
      };
    }
    default:
      return { status: "error", error: `unknown_tool: ${tool}` };
  }
};
