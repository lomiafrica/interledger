import type { LomiLedgerStore } from "../ledger/store.js";
import type { RhyzaAdminClient } from "../rhyza/admin-client.js";
import type {
  MoneyEnvironment,
  ReconcileDiscrepancy,
  ReconcileReport,
} from "../types.js";

/**
 * Three-way reconciler comparing:
 * 1. Rhyza Admin API completed payment intents & outgoing payments
 * 2. lomi. adapter ledger movements (`credits`, `debits`, `holds`, `quarantines`)
 * 3. Account balance conservation (`opening + credits - debits === currentBalance`)
 */
export async function reconcileCorridorState(input: {
  store: LomiLedgerStore;
  adminClient: RhyzaAdminClient;
  environment: MoneyEnvironment;
  openingBalancesMinor?: ReadonlyMap<string, number>;
}): Promise<ReconcileReport> {
  const discrepancies: ReconcileDiscrepancy[] = [];
  const accounts = input.store.listAccounts();
  const movements = input.store.listMovements();
  const holds = input.store.listHolds();
  const transactions = input.store.listTransactions();
  const bindings = input.store.listBindings();
  const ourWalletUrls = new Set(bindings.map((b) => b.walletAddressUrl));
  const ourPathNames = new Set(bindings.map((b) => b.pathName));

  // 1. Account balance conservation check
  for (const acc of accounts) {
    if (acc.environment !== input.environment) continue;
    const opening = input.openingBalancesMinor?.get(acc.accountId) ?? 0;
    let totalCredits = 0;
    let totalDebits = 0;
    for (const m of movements) {
      if (
        m.accountId === acc.accountId &&
        m.environment === input.environment
      ) {
        if (m.direction === "credit") totalCredits += m.amountMinor;
        if (m.direction === "debit") totalDebits += m.amountMinor;
      }
    }
    const expectedBalance = opening + totalCredits - totalDebits;
    const actualBalance =
      input.environment === "live"
        ? acc.liveBalanceMinor
        : acc.testBalanceMinor;

    if (expectedBalance !== actualBalance) {
      discrepancies.push({
        kind: "ledger_balance_mismatch",
        referenceId: acc.accountId,
        detail: `Account ${acc.accountId} (${acc.currencyCode}): expected=${expectedBalance}, actual=${actualBalance}`,
      });
    }
  }

  // 2. Rhyza completed incoming payment intents <-> lomi. ledger credit or sanctions quarantine
  const rhyzaIntents = await input.adminClient.listPaymentIntents();
  let completedIntentsChecked = 0;
  for (const intent of rhyzaIntents) {
    const belongsToUs =
      ourWalletUrls.has(intent.walletAddress) ||
      ourPathNames.has(intent.walletAddress);
    if (!belongsToUs || intent.state !== "COMPLETED") continue;
    completedIntentsChecked += 1;

    const hasCredit = movements.some(
      (m) =>
        m.referenceType === "interledger_incoming" &&
        m.referenceId === intent.id,
    );
    const quarantinedTx = transactions.find(
      (t) =>
        t.rhyzaPaymentIntentId === intent.id && t.status === "held_sanctions",
    );

    if (!hasCredit && !quarantinedTx) {
      discrepancies.push({
        kind: "completed_intent_missing_credit",
        referenceId: intent.id,
        detail: `Rhyza intent ${intent.id} is COMPLETED (${intent.receivedAmount.value} ${intent.receivedAmount.assetCode}) with no ledger credit or sanctions hold`,
      });
    }
  }

  // 3. Rhyza completed outgoing payments <-> lomi. ledger debit
  const rhyzaPayments = await input.adminClient.listPayments();
  let completedPaymentsChecked = 0;
  for (const payment of rhyzaPayments) {
    const belongsToUs =
      ourWalletUrls.has(payment.senderWalletAddress) ||
      ourPathNames.has(payment.senderWalletAddress);
    if (!belongsToUs || payment.state !== "COMPLETED") continue;
    completedPaymentsChecked += 1;

    const hasDebit = movements.some(
      (m) =>
        m.referenceType === "interledger_outgoing" &&
        m.referenceId === payment.id,
    );
    if (!hasDebit) {
      discrepancies.push({
        kind: "completed_payment_missing_debit",
        referenceId: payment.id,
        detail: `Rhyza payment ${payment.id} is COMPLETED with no committed ledger debit`,
      });
    }
  }

  // 4. Active holds check against terminal Rhyza payment states
  const activeHolds = holds.filter(
    (h) => h.environment === input.environment && h.state === "held",
  );
  for (const hold of activeHolds) {
    const rhyzaPayment = rhyzaPayments.find((p) => p.id === hold.paymentId);
    if (
      rhyzaPayment &&
      (rhyzaPayment.state === "COMPLETED" ||
        rhyzaPayment.state === "FAILED" ||
        rhyzaPayment.state === "CANCELLED")
    ) {
      discrepancies.push({
        kind: "orphan_active_hold",
        referenceId: hold.paymentId,
        detail: `Hold ${hold.holdId} is still active while Rhyza payment ${hold.paymentId} is ${rhyzaPayment.state}`,
      });
    }
  }

  const quarantinedCount = transactions.filter(
    (t) => t.environment === input.environment && t.status === "held_sanctions",
  ).length;

  return {
    checkedAt: new Date().toISOString(),
    environment: input.environment,
    healthy: discrepancies.length === 0,
    accountsChecked: accounts.filter((a) => a.environment === input.environment)
      .length,
    completedIntentsChecked,
    completedPaymentsChecked,
    activeHoldsCount: activeHolds.length,
    quarantinedCount,
    discrepancies,
  };
}
