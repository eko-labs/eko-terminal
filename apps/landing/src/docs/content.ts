import { CHAIN_NAME, pick } from "../chain";

export type DocLink = { label: string; href: string };
export type Section = { id: string; title: string; paragraphs: string[]; links?: DocLink[] };
export type Guide = { id: string; label: string; intro: string; sections: Section[] };

const launchpad = pick({ elysium: "Montra", robinhood: "Pons" });
const coverage = pick({
  elysium: "The terminal follows supported Elysium launches and their Uniswap v4 pools.",
  robinhood: "The terminal follows Pons, Pangea and long.xyz launches on Robinhood Chain, on their bonding curves and in their Uniswap v4 pools. In-app trading routes supported native-ETH Pons curves, Pons/Pangea Uniswap v4 pools, and WETH-quoted long.xyz v4 pools; pools using unsupported hooks are scanned and scored without preparing trades through them.",
});
const routes = pick({
  elysium: "Supported trades use Uniswap v4 and native HYPE.",
  robinhood: "Supported trades use native ETH. EKO routes to the coin’s Pons curve before graduation and to supported Uniswap v4 pools (Pons, Pangea, and WETH-quoted long.xyz) after graduation. It declines curve buys that would complete the curve, waits for the pool when the curve closes, and declines to prepare swaps on pools running an unsupported hook.",
});
const launchSnipers = pick({ elysium: "10", robinhood: "35" });

export const guides: Guide[] = [
  {
    id: "overview",
    label: "Getting started",
    intro: `EKO is a research and trading terminal for ${CHAIN_NAME}. Read the evidence behind a coin’s verdict and use your own wallet if you choose to trade.`,
    sections: [
      { id: "coverage", title: "Which coins EKO follows", paragraphs: [coverage] },
      { id: "find", title: "Find a coin", paragraphs: [
        "Use the token’s contract address to distinguish it from coins with similar names. Radar and Pairs stream live WebSocket delta updates for tracked coins, or you can deep-link straight to /scan?address=0x… for an immediate block-stamped check. Open any coin to see the 5-minute tape pulse, verdict, interactive sell-check proof, and available trading route. Reading these pages requires no wallet.",
      ], links: [{ label: "Open Radar", href: "/radar" }, { label: "Browse Pairs", href: "/pairs" }, { label: "Scan an address", href: "/scan" }] },
    ],
  },
  {
    id: "senses",
    label: "Checks and verdicts",
    intro: "EKO combines deterministic rule-based checks on chain data with a simulated buy and sell. Conditions can change between a check and a trade.",
    sections: [
      { id: "verdicts", title: "Read the verdict and EKO score", paragraphs: [
        "No flags (clear) means the checks found no Monitor or Danger match. Informational findings can still appear. Monitor flags a reason to look closer. Danger means at least one higher-severity rule matched. Pending means the check is incomplete, for example when the simulation is unavailable or the launch fee window is still active. A Danger finding takes precedence over Pending.",
        "Every graded verdict is stamped to a chain block (asOfBlock, status block_stamped) with a deterministic keccak256 hash over the canonical verdict and sell-check simulation payload — no custom on-chain notary contract is required. EKO’s 0–100 score reflects the verdict band plus setup quality, and caps Clear coins at 75 when price drops 60% or more in the last hour because contract checks do not prevent market sell-offs.",
      ] },
      { id: "exit-cost", title: "Exit cost, dump test and playbooks", paragraphs: [
        "EKO simulates buying a coin and selling the resulting tokens on the same route at a recent block via read-only eth_call. Exit cost is the share of the input lost on that round trip, before network gas. EKO targets about $1,000 when it has a native-asset price. Separately, the dump test estimates what $100 held would be worth if tracked insiders sold into current liquidity.",
        "Each verdict is produced by deterministic rules in the public repository (honeypot sell failure, fee/tax traps, top-heavy holder concentration, launch snipers, early deployer selling, curve run-up, unconfirmed liquidity locks, and untrusted token-name bait). Every coin page and scan result includes an interactive Verify the math panel, and every new honeypot refusal records the block, venue, size and outcome on the Scoreboard so anyone can replay the same eth_call.",
      ], links: [{ label: "View the Scoreboard", href: "/scoreboard" }, { label: "Verify rules on GitHub", href: "https://github.com/eko-labs/eko-terminal" }] },
      { id: "proof", title: "Proof & independent verification", paragraphs: [
        "Every live honeypot refusal is logged with its exact block number (sellCheckBlock), venue route (Pons curve or Uniswap v4 pool), trade size in wei, simulated exit loss, and direct Blockscout token and block links. Both hits and misses are published openly on the Scoreboard and aggregated at /v1/proof so you do not have to take EKO’s summary on faith.",
        "To verify catches independently against the chain’s public RPC without relying on EKO’s server, run node scripts/verify-catches.mjs from the public repository. The script fetches recent block-pinned refusals from /v1/proof (or /v1/scoreboard?kind=honeypots_refused), verifies every token contract, block height, and route directly against the public RPC, and prints a reproducible verification table with Blockscout links.",
      ], links: [
        { label: "Live proof packet (/v1/proof)", href: "/v1/proof" },
        { label: "Refused honeypots JSON", href: "/v1/scoreboard?kind=honeypots_refused" },
        { label: "Open Scoreboard", href: "/scoreboard" },
        { label: "Replay script on GitHub", href: "https://github.com/eko-labs/eko-terminal/blob/main/scripts/verify-catches.mjs" },
      ] },
      { id: "supply", title: "Supply, repeat early buyers and wallet tracking", paragraphs: [
        `EKO uses transfers and trade events to estimate holder balances, deployer history, linked funders, and wallets that bought within ${launchSnipers} blocks of launch. Coin pages also surface factual repeat early-buyer signals (wallets that bought early on two or more graduated coins) and let you click + Track inline on any wallet row to follow its trades. Timing and repeat-entry counts are factual on-chain observations — they do not establish identity, bot usage, or future performance.`,
      ] },
      ...(pick({ elysium: [], robinhood: [
        { id: "curve", title: "Curve progress and run-up", paragraphs: [
          "Pons graduation progress compares the curve’s real ETH reserve, after fees and taxes, with its graduation threshold. The run-up check looks at how much supply has been bought off the curve, including net buying over the last hour. The separate run-up score shows the size of a hypothetical fall back to the starting curve price.",
        ] },
      ] })),
    ],
  },
  {
    id: "guardrails",
    label: "Trading",
    intro: routes,
    sections: [
      { id: "quote", title: "Review the quote, live P&L and defensive exit", paragraphs: [
        `The trade panel provides customizable ETH/USD buy presets, Quick Buy, 25%/50%/100% sell presets, per-trade caps, estimated and minimum output, estimated network fee, and warnings. When your connected wallet holds the coin, EKO shows live unrealized P&L from observed on-chain cost basis. Quotes expire after 30 seconds. EKO currently charges no terminal fee; network gas and ${launchpad} fees still apply.`,
        "A Danger honeypot finding blocks buys through EKO and warns on sells. If you hold a coin when a Danger warning fires, the panel surfaces a one-click Switch to Sell 100% button. Other Danger findings, incomplete checks, an active launch fee and large price impact can require acknowledgement. If the exact swap simulation fails, EKO declines to prepare the transaction.",
      ] },
      { id: "sign", title: "Sign with your own wallet", paragraphs: [
        `Sign in with your wallet on ${CHAIN_NAME}. Review and sign any token approvals required for a sell, then review the swap in your wallet. EKO prepares unsigned transactions and your wallet signs and submits them. A failed on-chain transaction can still cost gas.`,
      ], links: [{ label: "Terms of service", href: "/legal/terms" }, { label: "Risk disclosure", href: "/legal/risk" }] },
    ],
  },
  {
    id: "connect",
    label: "Connected agents",
    intro: "Connect Claude Desktop, Cursor, or any custom trading bot to EKO through its Model Context Protocol (MCP) endpoint at /mcp.",
    sections: [
      { id: "agent", title: "Connect and review an agent", paragraphs: [
        "Open the Agent MCP quickstart modal from the terminal sidebar for ready-to-copy Claude Desktop, Cursor, and HTTP MCP configs plus a live check_coin JSON preview. Public read tools work immediately without an account; to add policy preflight and trade preparation, sign in, register an agent in Mission Control, and use its access key.",
        "Preflight is advisory for actions outside EKO. Pausing an agent in Mission Control makes its preflight deny and blocks trade preparation for that agent. The agent and its wallet remain under your control.",
      ], links: [{ label: "Open Mission Control", href: "/mission" }, { label: "Open Radar", href: "/radar" }] },
    ],
  },
  {
    id: "privacy",
    label: "Privacy and data",
    intro: "EKO holds no user funds or wallet keys. Wallet addresses and on-chain transactions are public.",
    sections: [
      { id: "account", title: "What EKO keeps", paragraphs: [
        "Signing in links your public wallet address to an account. EKO stores session hashes, saved preferences, watchlists, alert settings and order history. Connecting an agent adds its settings, access-key hashes, journal and approvals.",
        "In Settings under Privacy & data, Delete my data removes your EKO account records. Public chain transactions remain on-chain.",
      ], links: [{ label: "Privacy policy", href: "/legal/privacy" }] },
    ],
  },
];
