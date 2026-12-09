// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { BotDetail } from "@drift/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";

import messages from "../../../../messages/en.json";
import { VmCostBreakdown } from "../components/vm-cost-breakdown";

afterEach(cleanup);

const vm = {
  volume: "3073.5",
  sodexFees: "0.6147",
  builderFees: "0",
  pricePnl: "-0.9988",
  openPnl: "0.0126",
  funding: "0",
  cost: "1.6135",
  costBudget: "5",
} as unknown as NonNullable<BotDetail["volumeMaker"]>;

const show = (ondo?: boolean) =>
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <VmCostBreakdown vm={vm} {...(ondo === undefined ? {} : { ondo })} />
    </NextIntlClientProvider>,
  );

describe("VmCostBreakdown venue fee label (#678)", () => {
  it("names the Ondo fee on an Ondo bot", () => {
    show(true);
    expect(screen.getByText(messages.agent.vm.breakdown.ondoFee)).toBeInTheDocument();
    expect(screen.queryByText(messages.agent.vm.breakdown.sodexFee)).toBeNull();
  });
  it("keeps the SoDEX fee label on a SoDEX bot", () => {
    show();
    expect(screen.getByText(messages.agent.vm.breakdown.sodexFee)).toBeInTheDocument();
  });
});
