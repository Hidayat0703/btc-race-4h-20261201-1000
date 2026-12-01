import { runBars } from './vendor/makefun-bars.ts';
import type { Bot, OrderInput } from './vendor/makefun-bars.ts';

export const PARAMETERS = {
  coreDip: 75n, coreTake: 100n, coreStop: 75n, coreHold: 240n,
  scalpDip: 2n, scalpTake: 80n, scalpStop: 60n, scalpHold: 60n,
  scalpSize: 110000000n, maxScalps: 3, scalpRecovery: true, coreRecovery: true,
};

type Sleeve = 'core' | 'scalp';
type Tranche = { id: string; sleeve: Sleeve; price: bigint; qty: bigint; bar: bigint };
type Pending = { side: 'buy'; sleeve: Sleeve } | { side: 'sell'; tranche: string };

// State belongs to one replay. Only confirmed fills create or remove inventory.
export function createBot(parameters = PARAMETERS): Bot {
  const closes: bigint[] = [];
  const tranches: Tranche[] = [];
  const pending = new Map<string, Pending>();
  const bps = 10000n;
  const minimum = 100000000n;
  return {
    onBatch(state, batch) {
      for (const fill of batch.fills) {
        const intent = pending.get(fill.client_id);
        pending.delete(fill.client_id);
        if (fill.status !== 'filled' || !intent) continue;
        if (intent.side === 'buy') {
          tranches.push({ id: fill.client_id, sleeve: intent.sleeve,
            price: BigInt(fill.price), qty: BigInt(fill.qty), bar: BigInt(batch.seq) });
        } else {
          const index = tranches.findIndex((tranche) => tranche.id === intent.tranche);
          if (index < 0) throw new Error('Sell fill has no matching tranche');
          tranches[index].qty -= BigInt(fill.qty);
          if (tranches[index].qty === 0n) tranches.splice(index, 1);
          else if (tranches[index].qty < 0n) throw new Error('Sell exceeded tranche inventory');
        }
      }

      const bar = batch.bars.find((item) => item.symbol === 'CBBTC');
      if (!bar) return [];
      const close = BigInt(bar.c);
      closes.push(close);
      if (state.warmingUp) return [];
      const held = state.positions.get('CBBTC')?.qty ?? 0n;
      const tracked = tranches.reduce((sum, tranche) => sum + tranche.qty, 0n);
      if (tracked !== held) throw new Error('Confirmed tranches disagree with account inventory');

      const orders: OrderInput[] = [];
      let remaining = held;
      // Sell only the intended tranche, with the latest-close notional floor checked.
      for (const tranche of tranches) {
        const core = tranche.sleeve === 'core';
        const take = core ? parameters.coreTake : parameters.scalpTake;
        const stop = core ? parameters.coreStop : parameters.scalpStop;
        const hold = core ? parameters.coreHold : parameters.scalpHold;
        const exit = close * bps >= tranche.price * (bps + take)
          || close * bps <= tranche.price * (bps - stop)
          || BigInt(batch.seq) - tranche.bar >= hold;
        if (!exit || orders.length >= 15 || tranche.qty > remaining) continue;
        if (tranche.qty !== remaining && state.value('CBBTC', tranche.qty, close) < minimum) continue;
        const client_id = `${tranche.sleeve}-sell-${batch.seq}-${orders.length}`;
        pending.set(client_id, { side: 'sell', tranche: tranche.id });
        orders.push({ side: 'sell', symbol: 'CBBTC', client_id,
          qty: tranche.qty, max_slippage_bps: 200 });
        remaining -= tranche.qty;
      }

      // Cash is the account's decision-time cash; queued sale proceeds are excluded.
      if (state.cash < parameters.scalpSize) return orders;
      const coreOpen = tranches.some((tranche) => tranche.sleeve === 'core');
      let high = 0n;
      if (closes.length >= 21) {
        for (let i = closes.length - 21; i < closes.length - 1; i++) {
          if (closes[i] > high) high = closes[i];
        }
      }
      let sleeve: Sleeve | null = null;
      let amount = 0n;
      if (!coreOpen && state.cash >= 200000000n && high > 0n
        && (!parameters.coreRecovery || close > closes[closes.length - 2])
        && close * bps <= high * (bps - parameters.coreDip)) {
        sleeve = 'core';
        amount = state.cash * 3n / 4n;
      } else if (closes.length >= 4
        && tranches.filter((tranche) => tranche.sleeve === 'scalp').length < parameters.maxScalps
        && (!parameters.scalpRecovery || close > closes[closes.length - 2])
        && close * bps <= closes[closes.length - 4] * (bps - parameters.scalpDip)) {
        sleeve = 'scalp';
        amount = parameters.scalpSize;
      }
      if (sleeve && amount >= minimum && amount <= state.cash) {
        const client_id = `${sleeve}-buy-${batch.seq}`;
        pending.set(client_id, { side: 'buy', sleeve });
        orders.push({ side: 'buy', symbol: 'CBBTC', client_id,
          notional_quote_units: amount, max_slippage_bps: 200 });
      }
      return orders;
    },
  };
}

if (import.meta.main) await runBars(createBot());
