# Exit check

Before you sell, check what selling your own amount would do. Open Exit check under a coin's chart and enter a number
of tokens, or, with your wallet connected, a share of what your wallet holds (25%, 50%, 100% or any share). EKO
simulates that sell on Robinhood Chain right now and shows what you would get back in the pool's own quote (ETH, WETH,
USDG or a stock token) and in dollars, the price impact of your size, the fees and taxes a sell pays, and how far below
the current price that leaves you. If the simulated sell reverts, it says the coin cannot be sold, and whether a small
sell still went through. It also says when a pool has no liquidity left, so a sell returns nothing, and when a pool
holds too little to take your whole amount.

The check is read-only: nothing is signed or sent, and your wallet is never asked for anything. Coins whose pool runs a
hook EKO has not reviewed, or that have no route EKO can simulate, are marked not checked rather than guessed. Each
person can run 20 checks a minute. Prices move, and a real sell can return less than the check shows.
