"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CircleCheck,
  FileText,
  GitBranch,
  LockKeyhole,
  QrCode,
  ReceiptText,
  ShieldAlert,
  ShieldCheck,
  WalletCards,
} from "lucide-react";
import { useLocale, LanguageSelector } from "@/lib/i18n/provider";
import { Logo } from "@/components/ui";

const ROUTES = [
  {
    id: "direct",
    name: "Direct liquidity",
    fee: "0.35%",
    slippage: "0.05%",
    output: 474.52,
  },
  {
    id: "split",
    name: "Split liquidity",
    fee: "0.60%",
    slippage: "0.08%",
    output: 473.33,
  },
  {
    id: "multi",
    name: "Multi-hop route",
    fee: "0.85%",
    slippage: "0.12%",
    output: 472.14,
  },
] as const;

type RouteId = (typeof ROUTES)[number]["id"];

const STEP_ICONS = [FileText, WalletCards, GitBranch, ReceiptText, ShieldCheck];

export default function JudgeDemo() {
  const { locale, t, money, number, date } = useLocale();
  const [step, setStep] = useState(0);
  const [selectedRoute, setSelectedRoute] = useState<RouteId>("direct");
  const route = ROUTES.find((candidate) => candidate.id === selectedRoute) ?? ROUTES[0];

  const stepItems = [
    { title: t("Invoice"), description: t("Review sample details") },
    { title: t("Simulated Pix funding"), description: t("Simulate a Pix funding event") },
    { title: t("Route comparison"), description: t("Compare and select a route") },
    { title: t("Simulated settlement receipt"), description: t("Review the simulated receipt") },
    { title: t("Evidence status"), description: t("Check evidence status") },
  ];

  function restart() {
    setStep(0);
    setSelectedRoute("direct");
  }

  return (
    <main className="judge-demo" id="main">
      <header className="judge-header">
        <Logo />
        <div className="judge-header-actions">
          <div className="judge-language-control">
            <LanguageSelector />
            <span className="judge-language-compact" aria-hidden="true">
              {locale === "pt-BR" ? "PT-BR" : "EN"}
            </span>
          </div>
          <Link
            className="judge-private-link"
            href="/sign-in"
            aria-label={t("GitHub sign-in · private workspace")}
          >
            <LockKeyhole size={14} aria-hidden="true" />
            <span className="judge-private-full">{t("GitHub sign-in · private workspace")}</span>
            <span className="judge-private-compact" aria-hidden="true">GitHub</span>
            <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </header>

      <section className="judge-intro">
        <div className="judge-intro-copy">
          <span className="judge-eyebrow">
            <span className="judge-eyebrow-dot" />
            {t("Guided demo")}
          </span>
          <h1>{t("A complete payment journey, without a login.")}</h1>
          <p>
            {t(
              "See how PONTE represents a cross-border payment—from a synthetic invoice to an evidence status—without connecting to a private workspace.",
            )}
          </p>
        </div>
        <aside className="judge-disclosure" role="note">
          <ShieldAlert size={21} aria-hidden="true" />
          <div>
            <strong>{t("Synthetic demonstration only")}</strong>
            <p>
              {t(
                "Every amount, Pix event, FX rate, route, USDG output and settlement shown here is synthetic. No funds move; no payment provider, wallet or network is connected.",
              )}
            </p>
          </div>
        </aside>
      </section>

      <div className="judge-workspace">
        <nav className="judge-steps" aria-label={t("Demo progress")}>
          <span className="judge-steps-label">{t("Demo progress")}</span>
          {stepItems.map((item, index) => {
            const StepIcon = STEP_ICONS[index];
            return (
              <button
                className={`judge-step-nav ${step === index ? "active" : ""} ${step > index ? "complete" : ""}`}
                type="button"
                key={item.title}
                disabled={index > step}
                aria-current={step === index ? "step" : undefined}
                data-testid={`judge-step-nav-${index}`}
                onClick={() => setStep(index)}
              >
                <span className="judge-step-icon">
                  {step > index ? <Check size={16} /> : <StepIcon size={16} />}
                </span>
                <span className="judge-step-label">
                  <strong>{item.title}</strong>
                  <small>{item.description}</small>
                </span>
              </button>
            );
          })}
          <div className="judge-steps-foot">
            <ShieldCheck size={15} />
            <span>{t("Only browser state")}</span>
          </div>
        </nav>

        <section className="judge-panel" aria-live="polite">
          <div className="judge-panel-top">
            <span className="mono">{t("STEP {current} OF {total}", { current: step + 1, total: 5 })}</span>
            <span className="judge-synthetic-pill">{t("All figures are synthetic")}</span>
          </div>
          <div className="judge-progress" aria-label={t("Demo progress")}>
            <span style={{ width: `${((step + 1) / 5) * 100}%` }} />
          </div>

          {step === 0 && (
            <div className="judge-step-content" data-testid="judge-step-0">
              <span className="judge-section-label">{t("Synthetic sample data")}</span>
              <h2 data-testid="judge-step-heading">{t("Review the synthetic invoice")}</h2>
              <p className="judge-step-intro">{t("Synthetic sample — not a real invoice.")}</p>
              <div className="judge-invoice-card">
                <div className="judge-invoice-heading">
                  <div className="judge-icon-tile"><FileText size={20} /></div>
                  <div>
                    <small>{t("Invoice reference")}</small>
                    <strong className="mono">PNT-DEMO-2026-1048</strong>
                  </div>
                  <span className="judge-state-pill">{t("Synthetic sample data")}</span>
                </div>
                <div className="judge-amount-block">
                  <small>{t("Funding amount")}</small>
                  <strong className="mono">{money(2500, "BRL")}</strong>
                  <span>BRL · {t("Synthetic sample data")}</span>
                </div>
                <div className="judge-detail-grid">
                  <div className="judge-detail-item">
                    <small>{t("Supplier")}</small>
                    <strong>Meridian Supply Co. <em>({t("Fictional")})</em></strong>
                  </div>
                  <div className="judge-detail-item">
                    <small>{t("Due date")}</small>
                    <strong>{date("2027-01-15")}</strong>
                  </div>
                  <div className="judge-detail-item">
                    <small>{t("Settlement asset")}</small>
                    <strong>USDG · {t("Synthetic sample data")}</strong>
                  </div>
                  <div className="judge-detail-item">
                    <small>{t("Selected route")}</small>
                    <strong>{t("Not selected yet")}</strong>
                  </div>
                </div>
              </div>
              <div className="judge-actions">
                <span className="judge-local-note"><ShieldCheck size={15} /> {t("Only browser state")}</span>
                <button className="judge-primary" type="button" data-testid="judge-next-pix" onClick={() => setStep(1)}>
                  {t("Continue to simulated Pix")} <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="judge-step-content" data-testid="judge-step-1">
              <span className="judge-section-label">{t("Simulated Pix")}</span>
              <h2 data-testid="judge-step-heading">{t("Simulated Pix funding")}</h2>
              <p className="judge-step-intro">{t("This is not a Pix payment request.")}</p>
              <div className="judge-pix-card">
                <div className="judge-pix-symbol"><QrCode size={34} /></div>
                <div className="judge-pix-details">
                  <small>{t("Pix simulation reference")}</small>
                  <strong className="mono">PONTE-DEMO-PIX-1048</strong>
                  <span>{t("Demo-only reference. It cannot be paid.")}</span>
                </div>
              </div>
              <div className="judge-detail-grid judge-pix-facts">
                <div className="judge-detail-item">
                  <small>{t("Sample payer")}</small>
                  <strong>Sample Importadora Ltda. <em>(fictional)</em></strong>
                </div>
                <div className="judge-detail-item">
                  <small>{t("Funding amount")}</small>
                  <strong className="mono">{money(2500, "BRL")}</strong>
                </div>
              </div>
              <div className="judge-warning">
                <ShieldAlert size={17} />
                <span>{t("No bank transfer, Pix message or external payment is sent.")}</span>
              </div>
              <div className="judge-actions">
                <button className="judge-back" type="button" onClick={() => setStep(0)}>
                  <ArrowLeft size={16} /> {t("Back")}
                </button>
                <button className="judge-primary" type="button" data-testid="judge-pix-confirm" onClick={() => setStep(2)}>
                  {t("Simulate Pix funding received")} <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="judge-step-content" data-testid="judge-step-2">
              <span className="judge-section-label">{t("Synthetic route")}</span>
              <h2 data-testid="judge-step-heading">{t("Synthetic route comparison")}</h2>
              <p className="judge-step-intro">{t("Select a simulated route")}</p>
              <div className="judge-fx-note">
                <span>{t("Illustrative FX rate")}</span>
                <strong className="mono">{t("1 USDG = R$ {rate}", { rate: number(5.25, 2) })}</strong>
                <small>{t("Synthetic FX")}</small>
              </div>
              <div className="judge-route-list" role="group" aria-label={t("Select a simulated route")}>
                {ROUTES.map((candidate) => (
                  <button
                    type="button"
                    key={candidate.id}
                    className={`judge-route-card ${selectedRoute === candidate.id ? "selected" : ""}`}
                    aria-pressed={selectedRoute === candidate.id}
                    data-testid={`judge-route-${candidate.id}`}
                    onClick={() => setSelectedRoute(candidate.id)}
                  >
                    <span className="judge-route-radio">{selectedRoute === candidate.id ? <CircleCheck size={17} /> : <span />}</span>
                    <span className="judge-route-main">
                      <strong>{t(candidate.name)}</strong>
                      <small>{t("Fee")}: {candidate.fee} · {t("Slippage")}: {candidate.slippage}</small>
                    </span>
                    <span className="judge-route-output">
                      <strong className="mono">{number(candidate.output, 2)} USDG</strong>
                      <small>{t("Expected synthetic output")}</small>
                    </span>
                  </button>
                ))}
              </div>
              <div className="judge-actions">
                <button className="judge-back" type="button" onClick={() => setStep(1)}>
                  <ArrowLeft size={16} /> {t("Back")}
                </button>
                <button className="judge-primary" type="button" data-testid="judge-route-continue" onClick={() => setStep(3)}>
                  {t("Continue to simulated receipt")} <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="judge-step-content" data-testid="judge-step-3">
              <span className="judge-section-label">{t("Simulated settlement")}</span>
              <h2 data-testid="judge-step-heading">{t("Simulated settlement receipt")}</h2>
              <p className="judge-step-intro">{t("A receipt for the simulated flow—not proof of a payment.")}</p>
              <div className="judge-receipt-card">
                <div className="judge-receipt-status"><span><Check size={15} /> {t("Simulated complete")}</span><small>{t("Synthetic sample data")}</small></div>
                <div className="judge-receipt-total">
                  <small>{t("Simulated output")}</small>
                  <strong className="mono">{number(route.output, 2)} <span>USDG</span></strong>
                </div>
                <div className="judge-receipt-row"><span>{t("Synthetic receipt reference")}</span><strong className="mono">SIM-RECEIPT-1048</strong></div>
                <div className="judge-receipt-row"><span>{t("Invoice reference")}</span><strong className="mono">PNT-DEMO-2026-1048</strong></div>
                <div className="judge-receipt-row"><span>{t("Selected route")}</span><strong>{t(route.name)}</strong></div>
                <div className="judge-receipt-row"><span>{t("Fee")}</span><strong>{route.fee}</strong></div>
                <div className="judge-receipt-row"><span>{t("Illustrative FX rate")}</span><strong>1 USDG = R$ {number(5.25, 2)}</strong></div>
              </div>
              <div className="judge-warning">
                <ShieldAlert size={17} />
                <span>{t("No blockchain transaction occurred.")} {t("No transaction hash")}. {t("No provider confirmation")}.</span>
              </div>
              <div className="judge-actions">
                <button className="judge-back" type="button" onClick={() => setStep(2)}>
                  <ArrowLeft size={16} /> {t("Back")}
                </button>
                <button className="judge-primary" type="button" data-testid="judge-receipt-evidence" onClick={() => setStep(4)}>
                  {t("View evidence status")} <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="judge-step-content" data-testid="judge-step-4">
              <span className="judge-section-label">{t("Evidence status")}</span>
              <h2 data-testid="judge-step-heading">{t("No application evidence has been anchored yet.")}</h2>
              <p className="judge-step-intro">{t("No evidence record created")}</p>
              <div className="judge-evidence-card">
                <div className="judge-evidence-icon"><ShieldAlert size={22} /></div>
                <div>
                  <strong>{t("No application evidence has been anchored yet.")}</strong>
                  <p>{t("The guided demo runs entirely in local browser state. It does not create invoices, payments, evidence records or outbox entries, and it does not submit anything to Arbitrum.")}</p>
                </div>
              </div>
              <div className="judge-evidence-facts">
                <div><span>{t("Evidence status")}</span><strong>{t("No evidence record created")}</strong></div>
                <div><span>{t("Blockchain transaction")}</span><strong>{t("No transaction hash")}</strong></div>
                <div><span>{t("Application evidence")}</span><strong>{t("Not anchored")}</strong></div>
              </div>
              <div className="judge-actions">
                <button className="judge-back" type="button" onClick={() => setStep(3)}>
                  <ArrowLeft size={16} /> {t("Back")}
                </button>
                <button className="judge-primary" type="button" data-testid="judge-demo-restart" onClick={restart}>
                  {t("Restart demo")} <ArrowRight size={16} />
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      <footer className="judge-footer">
        <span>© PONTE · {t("Synthetic demonstration only")}</span>
        <span>{t("No real funds moved")} · {t("Only browser state")}</span>
      </footer>
    </main>
  );
}
