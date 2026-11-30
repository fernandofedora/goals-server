// Read-only diagnosis for scheduled payments that lost their account or card
// (see Trello #76). Until commit 37c6b1e, pausing or resuming a payment
// cleared its AccountId/CardId, and every occurrence the cron recorded after
// that was saved without an account or card, so it stopped moving the balance.
//
//   npm run diagnose:scheduled            # report
//   npm run diagnose:scheduled -- --json  # same data as JSON
//
// It only runs SELECTs: nothing is written. Uses the database from .env.
//
// For each payment whose method is 'account' or 'card' it reports:
//   - whether the payment itself lost its link (AccountId/CardId is NULL),
//   - the transactions it recorded with no account and no card,
//   - the account or card it would get back, taken from the transactions the
//     same payment recorded while it was still linked.
// No link is proposed when there is no linked history, when the history points
// to more than one account/card, or when that account/card does not belong to
// the same user.
import { pathToFileURL } from 'url';
import { Op } from 'sequelize';
import { sequelize } from '../src/config/db.js';
import {
  ScheduledPayment,
  Transaction,
  Account,
  Card,
} from '../src/models/index.js';

const LINK_FIELD = { account: 'AccountId', card: 'CardId' };

export async function diagnose({ transaction } = {}) {
  const q = { raw: true, transaction };

  const payments = await ScheduledPayment.findAll({
    ...q,
    where: { paymentMethod: { [Op.in]: ['account', 'card'] } },
    attributes: [
      'id', 'UserId', 'name', 'status', 'paymentMethod',
      'AccountId', 'CardId', 'amount', 'type', 'updatedAt',
    ],
    order: [['UserId', 'ASC'], ['id', 'ASC']],
  });
  if (payments.length === 0) return [];

  const txs = await Transaction.findAll({
    ...q,
    where: { ScheduledPaymentId: { [Op.in]: payments.map((p) => p.id) } },
    attributes: [
      'id', 'ScheduledPaymentId', 'date', 'amount',
      'paymentMethod', 'AccountId', 'CardId',
    ],
    order: [['date', 'ASC']],
  });

  const accounts = await Account.findAll({ ...q, attributes: ['id', 'UserId', 'name'] });
  const cards = await Card.findAll({ ...q, attributes: ['id', 'UserId', 'name', 'last4'] });
  const owners = {
    account: new Map(accounts.map((a) => [a.id, a])),
    card: new Map(cards.map((c) => [c.id, c])),
  };

  const byPayment = new Map();
  for (const t of txs) {
    if (!byPayment.has(t.ScheduledPaymentId)) byPayment.set(t.ScheduledPaymentId, []);
    byPayment.get(t.ScheduledPaymentId).push(t);
  }

  const findings = [];
  for (const p of payments) {
    const field = LINK_FIELD[p.paymentMethod];
    const own = byPayment.get(p.id) || [];
    const unlinked = own.filter((t) => t.AccountId == null && t.CardId == null);
    const paymentLost = p[field] == null;
    if (!paymentLost && unlinked.length === 0) continue;

    // Candidate link: the current one if it survived, otherwise the one the
    // payment's linked transactions used.
    const historyIds = [...new Set(own.map((t) => t[field]).filter((v) => v != null))];
    let proposedId = null;
    let reason;
    if (!paymentLost) {
      proposedId = p[field];
      reason = 'payment still linked; only its transactions lost the link';
    } else if (historyIds.length === 1) {
      proposedId = historyIds[0];
      reason = 'taken from earlier linked transactions';
    } else if (historyIds.length > 1) {
      reason = `ambiguous: history uses ${historyIds.join(', ')}`;
    } else {
      // Deleting an account/card also clears the link on its transactions, so
      // this covers both "never linked" and "its account/card was deleted".
      reason = 'no linked history (never linked, or its account/card was deleted): the user must choose';
    }

    let target = proposedId != null ? owners[p.paymentMethod].get(proposedId) : null;
    if (proposedId != null && (!target || target.UserId !== p.UserId)) {
      reason = `${p.paymentMethod} ${proposedId} no longer exists for this user (deleted?)`;
      proposedId = null;
      target = null;
    }

    const sum = unlinked.reduce((s, t) => s + Number(t.amount), 0);
    findings.push({
      paymentId: p.id,
      userId: p.UserId,
      name: p.name,
      status: p.status,
      method: p.paymentMethod,
      type: p.type,
      paymentLostLink: paymentLost,
      proposed: target
        ? { id: target.id, name: target.name, ...(target.last4 ? { last4: target.last4 } : {}) }
        : null,
      reason,
      unlinkedTransactions: {
        count: unlinked.length,
        total: Number(sum.toFixed(2)),
        from: unlinked[0]?.date ?? null,
        to: unlinked.at(-1)?.date ?? null,
        byMethod: unlinked.reduce((m, t) => ({ ...m, [t.paymentMethod]: (m[t.paymentMethod] || 0) + 1 }), {}),
        ids: unlinked.map((t) => t.id),
      },
    });
  }
  return findings;
}

export function printReport(findings) {
  if (findings.length === 0) {
    console.log('No affected scheduled payments found.');
    return;
  }
  const fixable = findings.filter((f) => f.proposed);
  const txCount = findings.reduce((s, f) => s + f.unlinkedTransactions.count, 0);
  const users = new Set(findings.map((f) => f.userId)).size;

  console.log(`Affected scheduled payments: ${findings.length} (users: ${users})`);
  console.log(`  payments that lost their link: ${findings.filter((f) => f.paymentLostLink).length}`);
  console.log(`  transactions without account/card: ${txCount}`);
  console.log(`  with a proposed link: ${fixable.length} | need a manual decision: ${findings.length - fixable.length}\n`);

  for (const f of findings) {
    const tx = f.unlinkedTransactions;
    const target = f.proposed
      ? `${f.method} #${f.proposed.id} "${f.proposed.name}"${f.proposed.last4 ? ` ****${f.proposed.last4}` : ''}`
      : 'none';
    console.log(`#${f.paymentId} "${f.name}" (user ${f.userId}, ${f.method}, ${f.type}, ${f.status})`);
    console.log(`   payment lost link: ${f.paymentLostLink ? 'yes' : 'no'}`);
    console.log(`   unlinked transactions: ${tx.count}${tx.count ? ` | total ${tx.total} | ${tx.from} .. ${tx.to} | saved as ${JSON.stringify(tx.byMethod)}` : ''}`);
    console.log(`   proposed link: ${target} (${f.reason})\n`);
  }
}

async function main() {
  try {
    const findings = await diagnose();
    if (process.argv.includes('--json')) console.log(JSON.stringify(findings, null, 2));
    else printReport(findings);
  } finally {
    await sequelize.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
