# Smoke evidence

The committed `evidence/smoke/` bundles record their own tested revisions
and UTC dates. Deployment facts and ABIs are indexed in the
[Base registry guide](REGISTRY.md). For commands, exact block identities
and sanitized logs, open the individual bundle.

| Bundle | Date (UTC) | Tested commit | Observed and remaining limits |
| --- | --- | --- | --- |
| [Episode 003](../evidence/smoke/episode-003/SMOKE.md) | 2026-12-10 | `9668de7b6d94ed09462a2d2c8b33e5964512a5ac` | Ready instrumented preflight with incomplete costing, actual Base heads and a read-only archive code check. The shipped entry point rejected the private provider URL. Instrumented scans reached distinct heads but failed to append, leaving no stored sized quotes, delayed rechecks or local-fork executions. Zero stored quotes reflects missing coverage. The offline losing-route revert was a unit fixture. |
| [Episode 004](../evidence/smoke/episode-004/SMOKE.md) | 2026-12-10 | `8d35abf9bbb9678bc09376be5a31d89fb0849b6c` | The shipped CLI saved 24 gross-negative sized quotes across two Base heads. Zero qualified, so no delayed rechecks were eligible or observed. Two local-fork attempts on one journal quote produced one compiler-unavailable result and one genuine second-leg minimum-output revert. There was no repayment or verified full route costing. |

From the checkout root, check the archived bundle bytes and the episode
004 journal counts offline.

```sh
sha256sum -c evidence/smoke/episode-003/MANIFEST.sha256
(cd evidence/smoke/episode-004 && sha256sum -c MANIFEST.sha256)
node evidence/smoke/episode-004/verify-capture.mjs
```

Realized live profit is zero. There is no multi-day observation history.
Unit fixtures exercise code paths. Sized quotes measure pinned quoter
outputs. Delayed rechecks need actual later observations for qualifying
originals, and local-fork results measure only the tested route at its
pin. Passing tests establishes no profitability.
[Interpreting journal results](ECONOMICS.md#what-the-journal-can-establish)
