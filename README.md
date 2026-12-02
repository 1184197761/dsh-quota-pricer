# dsh-quota-pricer

Let cost-aware routing see **which model is discounted right now**, instead of a static price table.

## The problem

A cost-aware router typically prices hops from a static registry. Promotional pricing is not static — it is a function of wall-clock time. A 50% off-peak window, a "weekday peak hours are full price" badge, a weekend discount: none of these can be expressed in a table that is written once and read forever.

The result is that the router keeps preferring whichever hop was cheapest *when the table was authored*, even while a different hop is half price at this moment.

This plugin makes the table time-dependent: every 5 minutes it recomputes the *currently effective* price of each model and atomically rewrites the registry. Whatever consumes that registry picks up the new numbers on its next read — no restart, no reload.

It is a pure offline function of the clock. No network calls, no scheduled tasks, no autostart entries, no vbs shims.

## How it works

1. Read `base-prices.json` — each model's **full-price / peak-time** multiplier, plus the id of the rule that decides when it is discounted.
2. Evaluate the rule against the current time in a fixed timezone (`Asia/Shanghai`), yielding an `eff` factor (`1` = full price, `0.5` = half).
3. Multiply by `PRICE_SCALE` (`1e-6`) to land in a per-token dollar magnitude, and write two files into the consumer's registry directory:
   - `pricing.user.json` — `{entries:[{provider, model, input, output}]}`
   - `order.user.json` — every model sorted ascending by effective price, for consumers that reorder a chain rather than rank within a hop
4. Consumers that reload on mtime pick the change up within about a second.

## Discount rules shipped

Timezone is fixed at `Asia/Shanghai`. Rules are plain functions in `RULES` — add your own.

| rule id | applies to | discounted when |
| --- | --- | --- |
| `flat` | everything not listed below | never (always full price) |
| `workbuddy-ds-peak` | WorkBuddy DeepSeek models | weekdays **09:00–12:00** and **14:00–18:00** are full price; all other times, plus weekends, are 50% off |
| `trae-offpeak` | Trae DeepSeek / Doubao models | weekdays **00:00–09:00**, **12:00–14:00**, **18:00–24:00**, plus weekends all day, are 50% off |

The two windows are exact complements of each other, which is why a chain containing both can be reordered around the clock rather than only at night.

Both rule definitions were transcribed from what the providers' own usage endpoints report (a `discountPercent: 50` and an explicit minute-window list respectively), not guessed. **They are provider-specific and will rot** — check them against your own account before trusting the output.

## Tools

### `quota_price_status` (read-only)

Prints the currently effective table, the next refresh time, and — importantly — a **same-process live probe** that imports the consumer's pricing module and asks it what it actually sees, rather than inferring from the file's byte size. Then it lists recent ledger rows that were actually priced.

### `quota_price_probe`

Sends a real 1-token request through the router, then reads the ledger back to report which hop it landed on, at what `hop_index`, with what `estimated_cost_usd` and a true/false `price_known`. This is how you prove the chain *discount → cost → model choice* is actually connected, instead of trusting an in-process import.

## Configuration

| environment variable | default | meaning |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | DSH home directory |
| `DSH_PROFILE` | `desktop` | profile name, used for the `node_modules` probe path |
| `DSH_SMART_PROVIDER_DIR` | `$DSH_HOME/dsh-plugins/dsh-smart-provider` | consumer install directory |
| `DSH_QUOTA_PRICER_OUT` | `$DSH_SMART_PROVIDER_DIR/registry/pricing.user.json` | price table output |
| `DSH_QUOTA_PRICER_ORDER_OUT` | `$DSH_SMART_PROVIDER_DIR/registry/order.user.json` | order table output |
| `DSH_SMART_COST_FILE` | `$DSH_HOME/smart-provider/cost.jsonl` | ledger to read back |

Nothing is hardcoded to a machine-specific path; every location derives from `DSH_HOME`.

## Known boundaries

- **The multiplier is not money.** Upstream usage endpoints report a `creditMultiplier` (a credit ratio), not a currency amount. `multiplier × 1e-6` is used to land in a plausible per-token dollar magnitude. **Relative ordering is correct; the absolute value is an order-of-magnitude approximation and is not a bill.** Do not reconcile an invoice against it.
- **It reorders a chain; it does not add or remove hops.** Models absent from `order.user.json` keep their relative positions.
- **You need hysteresis on the consumer side.** If the head of a chain flips every time the clock crosses a discount boundary, the saving is paid back in discarded prompt-prefix cache on every switch. A 25% hurdle is a reasonable starting point: a challenger must be at least 25% cheaper before it is allowed to take the head. A genuine 50% window clears that easily; a 5% wobble does not.
- **Providers with no discount information are written at base price**, not guessed.
- **This plugin does not do account-pool, cooldown, health-check or quota-exhaustion handling.** Those belong to the router.

## Install

```bash
mkdir -p "$DSH_HOME/dsh-plugins"
git clone https://github.com/1184197761/dsh-quota-pricer "$DSH_HOME/dsh-plugins/dsh-quota-pricer"
```

Then add it to the profile (`~/.dsh/profiles/<profile>/package.json`) as a `link:` dependency and list it in `dsh.profile.bundles`, or install it as a bundle if your DSH build supports bundle installs.

## License

MIT. See [LICENSE](./LICENSE).
