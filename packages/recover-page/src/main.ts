import type { RecoveryFile } from '@ferry/core';
import { inspectRecovery, loadRecoveryFile, type Inspection } from './logic.js';
import { deriveRecoveryRoot, type Hex32 } from '@ferry/core';
import {
  broadcastBch,
  broadcastBchTx,
  FULCRUM_URLS,
  createBrowserPorts,
  sendWithWallet,
  type Eip1193,
} from './ports.js';
import {
  connectBchSource,
  parseAddressList,
  parseRescueKey,
  scanBchLocks,
  walkWalletAddresses,
  type BchSource,
  type ScannedLock,
  type UnmatchedLock,
} from './bch-scan.js';
import { startWizardPairing, type WizardPairing } from './wizard.js';
import {
  claimCall,
  discoverWallets,
  type FoundWallet,
  politeLockReader,
  reverseState,
  scanWalletSwaps,
  SCAN_CONCURRENCY,
  refundCall,
  signRecoveryKey,
  solverLockState,
  swapState,
  walletRecoveryChains,
} from './wallet.js';

/** Replaced at build time from the chain facts: public endpoints per EVM chain id. */
declare const __RPC_URLS__: Record<number, string[]>;
declare const __EXPLORER_URLS__: Record<number, string>;

type Child = Node | string | null | false | undefined;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = String(value);
    else if (key.startsWith('on') && typeof value === 'function')
      node.addEventListener(key.slice(2), value as EventListener);
    else if (value !== undefined && value !== null && value !== false)
      node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function copyButton(label: string, text: string): HTMLButtonElement {
  return h(
    'button',
    {
      type: 'button',
      class: 'secondary',
      onclick: async (event: Event) => {
        const button = event.currentTarget as HTMLButtonElement;
        try {
          await navigator.clipboard.writeText(text);
          button.textContent = 'Copied';
        } catch {
          button.textContent = 'Select the text and copy it';
        }
      },
    },
    label,
  );
}

const root = document.getElementById('app')!;
const outputHeading = h(
  'h2',
  { class: 'section', hidden: 'true' },
  'What you can do now',
);
const output = h('div', { id: 'output', 'aria-live': 'polite' });
/**
 * A one-line input that takes pasted text with several lines (a whole key file, a list of
 * addresses, formatted JSON): a one-line field would glue the lines together, so line breaks
 * become spaces.
 */
function pasteInput(
  props: Record<string, unknown>,
  onChange: () => void = () => undefined,
): HTMLInputElement {
  return h('input', {
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    ...props,
    oninput: () => onChange(),
    onpaste: (event: Event) => {
      const text = (event as ClipboardEvent).clipboardData?.getData('text');
      if (text === undefined || !/[\r\n]/.test(text)) return;
      event.preventDefault();
      const input = event.target as HTMLInputElement;
      input.setRangeText(
        text.replace(/\s*[\r\n]+\s*/g, ' ').trim(),
        input.selectionStart ?? input.value.length,
        input.selectionEnd ?? input.value.length,
        'end',
      );
      onChange();
    },
  });
}

const fileText = pasteInput(
  {
    id: 'file-text',
    placeholder:
      'Or paste recovery file JSON: {"version": 1, "orderId": "0x..."}',
    'aria-label': 'Recovery file contents',
  },
  () => syncLoadButton(),
);
const evmEndpoint = h('input', {
  id: 'evm-endpoint',
  type: 'url',
  placeholder: 'https://… (optional)',
  'aria-label': 'EVM endpoint',
});
const bchServer = h('input', {
  id: 'bch-server',
  type: 'text',
  placeholder: 'wss://… (optional)',
  'aria-label': 'Bitcoin Cash server',
});

let current: RecoveryFile | null = null;

function show(...nodes: Child[]) {
  const kept = nodes.filter(Boolean) as Node[];
  output.replaceChildren(...kept);
  outputHeading.hidden = kept.length === 0;
}

function note(text: string, kind: 'ok' | 'warn' | 'bad' = 'ok') {
  return h(
    'p',
    { class: `note ${kind}`, role: kind === 'bad' ? 'alert' : null },
    text,
  );
}

function ports() {
  return createBrowserPorts({
    rpcUrls: __RPC_URLS__,
    rpcOverride: evmEndpoint.value.trim() || undefined,
    fulcrumOverride: bchServer.value.trim() || undefined,
  });
}

function summary(file: RecoveryFile): HTMLElement {
  const forward = file.terms.direction === 'EVM_TO_BCH';
  return h(
    'section',
    { class: 'card', 'data-testid': 'summary' },
    h('h2', {}, 'Your swap'),
    h(
      'p',
      {},
      forward
        ? `You locked a stablecoin on chain ${file.contracts.evm.chainId} to receive ${file.terms.bchToken} on Bitcoin Cash.`
        : `You locked ${file.terms.bchToken} on Bitcoin Cash to receive a stablecoin on chain ${file.contracts.evm.chainId}.`,
    ),
    h(
      'dl',
      {},
      h('dt', {}, 'Order'),
      h('dd', {}, file.orderId),
      h('dt', {}, 'EVM contract'),
      h('dd', {}, file.contracts.evm.htlcAddress),
      h('dt', {}, 'EVM amount (smallest units)'),
      h('dd', {}, file.terms.evmAmount.toString()),
      h('dt', {}, `${file.terms.bchToken} amount (smallest units)`),
      h('dd', {}, file.terms.bchTokenAmount.toString()),
      h('dt', {}, 'EVM refund deadline'),
      h('dd', {}, new Date(file.terms.evmDeadline * 1000).toUTCString()),
      h('dt', {}, 'Bitcoin Cash refund height'),
      h('dd', {}, String(file.terms.bchRefundHeight)),
    ),
  );
}

function evmCard(result: Inspection): HTMLElement | null {
  const call = result.evmCall;
  if (!call) return null;
  const ready = result.plan?.actions.some((a) => a.chain === 'EVM') ?? false;
  const wallet = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  const status = h('div', { 'data-testid': 'evm-status' });
  const send = h(
    'button',
    {
      type: 'button',
      disabled: ready && wallet ? null : 'true',
      onclick: async () => {
        status.replaceChildren('Check your wallet…');
        try {
          const hash = await sendWithWallet(wallet!, {
            to: call.to,
            data: call.data,
            value: call.value,
            chainId: call.chainId,
          });
          status.replaceChildren(
            note(
              `Sent. Transaction: ${hash}. It can take a minute to confirm.`,
            ),
          );
        } catch (error) {
          status.replaceChildren(
            note(error instanceof Error ? error.message : String(error), 'bad'),
          );
        }
      },
    },
    `Send the ${call.action} with my wallet`,
  );
  return h(
    'section',
    { class: 'card', 'data-testid': 'evm-card' },
    h('h2', {}, `EVM: ${call.action}`),
    ready
      ? note('This is ready now.')
      : note(
          'Not ready yet, see the status above. Do not send it before then.',
          'warn',
        ),
    h(
      'p',
      {},
      call.action === 'refund'
        ? 'The refund returns your funds to the address that locked them. Anyone can send it, and any funded wallet can pay for it.'
        : 'The claim sends the stablecoin to you. Anyone can send it, and any funded wallet can pay for it.',
    ),
    wallet
      ? send
      : note(
          'No browser wallet was found. Use the details below instead.',
          'warn',
        ),
    status,
    h(
      'details',
      {},
      h('summary', {}, 'Send it yourself (any wallet or block explorer)'),
      h(
        'p',
        {},
        `On the block explorer for chain ${call.chainId}, open the contract below, choose Write Contract, connect a wallet and call ${call.action}.`,
      ),
      h(
        'pre',
        {},
        `Contract: ${call.to}\nFunction: ${call.action}\nLock id:  ${call.lockId}`,
      ),
      h('p', {}, 'Or send this raw call data to the contract (value 0):'),
      h('pre', { class: 'wrap' }, call.data),
      copyButton('Copy call data', call.data),
    ),
  );
}

function bchCard(result: Inspection): HTMLElement | null {
  const wantsBch = result.plan?.actions.some((a) => a.chain === 'BCH') ?? false;
  if (!wantsBch) return null;
  const tx = result.bchTx;
  if (!tx) {
    return h(
      'section',
      { class: 'card', 'data-testid': 'bch-card' },
      h('h2', {}, 'Bitcoin Cash'),
      note(
        `The transaction could not be built. ${result.bchTxError ?? ''}`,
        'bad',
      ),
    );
  }
  const status = h('div', { 'data-testid': 'bch-status' });
  return h(
    'section',
    { class: 'card', 'data-testid': 'bch-card' },
    h('h2', {}, `Bitcoin Cash: ${tx.action}`),
    note(
      'This is ready now. It needs no wallet and no signature: the contract pays you directly.',
    ),
    h('p', {}, `Transaction id: ${tx.txid}`),
    h(
      'button',
      {
        type: 'button',
        onclick: async () => {
          status.replaceChildren('Sending…');
          try {
            const txid = await broadcastBch(
              result.file,
              tx.txHex,
              bchServer.value.trim() || undefined,
            );
            status.replaceChildren(note(`Sent. Transaction id: ${txid}`));
          } catch (error) {
            status.replaceChildren(
              note(
                error instanceof Error ? error.message : String(error),
                'bad',
              ),
            );
          }
        },
      },
      `Send the ${tx.action} through a public server`,
    ),
    status,
    h(
      'details',
      {},
      h('summary', {}, 'Send it yourself (any Bitcoin Cash node or explorer)'),
      h(
        'p',
        {},
        'Paste this signed transaction into any "broadcast transaction" tool:',
      ),
      h('pre', { class: 'wrap' }, tx.txHex),
      copyButton('Copy transaction', tx.txHex),
    ),
  );
}

function explorerTxUrl(chainId: number, hash: string): string | null {
  const base =
    typeof __EXPLORER_URLS__ !== 'undefined'
      ? __EXPLORER_URLS__[chainId]
      : undefined;
  return base ? `${base.replace(/\/+$/, '')}/tx/${hash}` : null;
}

function bchExplorerTxUrl(
  network: 'mainnet' | 'chipnet',
  hash: string,
): string {
  const clean = hash.replace(/^0x/i, '');
  return network === 'chipnet'
    ? `https://chipnet.bchexplorer.info/tx/${clean}`
    : `https://bchexplorer.info/tx/${clean}`;
}

function render(result: Inspection) {
  const parts: Child[] = [summary(result.file)];
  if (result.errors.evm) {
    parts.push(
      note(`Could not read the EVM chain. ${result.errors.evm}`, 'bad'),
    );
  }
  if (result.errors.bch) {
    parts.push(
      note(`Could not read Bitcoin Cash. ${result.errors.bch}`, 'bad'),
    );
  }
  if (result.evm?.lockStatus === 'refunded') {
    const isRelease = result.evm.refundKind === 'release';
    const heading = isRelease
      ? 'The solver returned your funds'
      : result.evm.refundKind === 'keeper'
        ? 'Refunded automatically'
        : 'Refunded';
    const txHash = result.evm.refundTx;
    const url = txHash
      ? explorerTxUrl(result.file.contracts.evm.chainId, txHash)
      : null;
    parts.push(
      h(
        'section',
        { class: 'card', 'data-testid': 'refund-status' },
        h('h2', {}, heading),
        url
          ? h(
              'p',
              {},
              h(
                'a',
                {
                  href: url,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  'data-testid': 'refund-explorer-link',
                },
                'View transaction on block explorer',
              ),
            )
          : null,
      ),
    );
  }
  if (result.bch?.refundTx) {
    const isRelease = result.bch.refundKind === 'release';
    const heading = isRelease ? 'The solver returned your funds' : 'Refunded';
    const txHash = result.bch.refundTx;
    const url = bchExplorerTxUrl(result.file.contracts.bch.network, txHash);
    parts.push(
      h(
        'section',
        { class: 'card', 'data-testid': 'refund-status' },
        h('h2', {}, heading),
        url
          ? h(
              'p',
              {},
              h(
                'a',
                {
                  href: url,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  'data-testid': 'refund-explorer-link',
                },
                'View transaction on block explorer',
              ),
            )
          : null,
      ),
    );
  }
  if (result.plan) {
    const summaryText =
      result.evm?.lockStatus === 'refunded'
        ? result.evm.refundKind === 'release'
          ? 'The solver returned your funds'
          : result.evm.refundKind === 'keeper'
            ? 'Refunded automatically'
            : result.plan.summary
        : result.bch?.refundTx
          ? result.bch.refundKind === 'release'
            ? 'The solver returned your funds'
            : 'Refunded'
          : result.plan.summary;
    parts.push(
      h(
        'section',
        { class: 'card', 'data-testid': 'plan' },
        h('h2', {}, 'Where things stand'),
        h('p', {}, summaryText),
        result.plan.waits.length > 0 &&
          h(
            'ul',
            {},
            ...result.plan.waits.map((wait) =>
              h('li', {}, `${wait.chain} ${wait.action}: ${wait.waitingFor}`),
            ),
          ),
        result.evm &&
          h(
            'p',
            { class: 'muted' },
            `EVM lock: ${result.evm.lockStatus}. Chain time: ${new Date(result.evm.nowSeconds * 1000).toUTCString()}.`,
          ),
        result.bch &&
          h(
            'p',
            { class: 'muted' },
            `Bitcoin Cash height: ${result.bch.tipHeight}. Outputs on the swap contract: ${result.bch.utxos.length}.`,
          ),
      ),
    );
  } else {
    parts.push(
      note(
        'Because a chain could not be read, no plan was made. Fix the endpoint below and check again, or use the EVM details to send it yourself once the deadline has passed.',
        'warn',
      ),
    );
  }
  parts.push(evmCard(result), bchCard(result));
  show(...parts);
}

async function check() {
  if (!current) return;
  show(note('Reading the chains…'));
  try {
    render(await inspectRecovery(current, ports()));
  } catch (error) {
    show(note(error instanceof Error ? error.message : String(error), 'bad'));
  }
}

function load(json: string) {
  try {
    current = loadRecoveryFile(json);
  } catch (error) {
    current = null;
    show(note(error instanceof Error ? error.message : String(error), 'bad'));
    return;
  }
  show(summary(current), note('File read. Checking the chains…'));
  void check();
}

const loadButton = h(
  'button',
  {
    type: 'button',
    class: 'load',
    disabled: 'true',
    onclick: () => load(fileText.value),
  },
  'Load File',
);

function syncLoadButton() {
  if (fileText.value.trim()) loadButton.removeAttribute('disabled');
  else loadButton.setAttribute('disabled', 'true');
}

const fileInput = h('input', {
  id: 'file-input',
  type: 'file',
  class: 'sr-only',
  accept: '.json,application/json',
  'aria-label': 'Recovery file',
  onchange: async (event: Event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) load(await file.text());
  },
});

const dropzone = h(
  'label',
  {
    class: 'dropzone',
    ondragover: (event: Event) => event.preventDefault(),
    ondrop: async (event: Event) => {
      event.preventDefault();
      const file = (event as DragEvent).dataTransfer?.files?.[0];
      if (file) load(await file.text());
    },
  },
  h('span', { class: 'drop-title' }, 'Choose recovery JSON file'),
  h('span', { class: 'drop-hint' }, 'or drag and drop here'),
  fileInput,
);

// ---- Recover with your wallet: sign one message, derive the secrets, scan every chain ----

const walletStatus = h('p', { class: 'status', role: 'status' });
const walletResults = h('div', { 'data-testid': 'wallet-recovery-results' });
const walletButton = h(
  'button',
  { type: 'button', class: 'pill', onclick: () => void recoverWithWallet() },
  'Recover with wallet',
);

function setWalletStatus(text: string) {
  walletStatus.textContent = text;
}

type FoundSwap = Awaited<ReturnType<typeof scanWalletSwaps>>['forward'][number];

/** One found lock: the chain, what can be done, and the button that does it. */
function swapRow(
  swap: FoundSwap,
  provider: Eip1193,
  kind: 'refund' | 'claim',
  root: Hex32,
): HTMLElement {
  const now = Math.floor(Date.now() / 1000);
  const state =
    kind === 'refund' ? swapState(swap, now) : reverseState(swap, now);
  const actionable = state.kind === 'refundable' || state.kind === 'claimable';
  const result = h('span', { class: 'status' });
  const cells: Child[] = [
    h(
      'div',
      { class: 'row-head' },
      h(
        'span',
        { class: 'row-name' },
        `${swap.chainName} · ${kind === 'claim' ? 'swap out of Bitcoin Cash' : 'swap into Bitcoin Cash'}`,
      ),
      h('span', { class: 'row-state' }, state.label),
    ),
  ];
  if (actionable) {
    cells.push(
      h(
        'button',
        {
          type: 'button',
          class: 'pill small',
          onclick: async () => {
            result.textContent = 'Check your wallet…';
            try {
              const call =
                kind === 'refund' ? refundCall(swap) : claimCall(swap, root);
              const hash = await sendWithWallet(provider, call);
              result.textContent = `Sent. Transaction: ${hash}. It can take a minute to confirm.`;
            } catch (error) {
              result.textContent =
                error instanceof Error ? error.message : String(error);
            }
          },
        },
        kind === 'refund'
          ? 'Send the refund with my wallet'
          : 'Claim my funds with my wallet',
      ),
      result,
    );
  }
  if (actionable && kind === 'refund') {
    cells.push(
      h(
        'p',
        { class: 'muted' },
        'Refund only if you never received the PUSD or MUSD for this swap.',
      ),
    );
  }
  return h('li', { class: 'row' }, ...cells);
}

const walletChooser = h('div', { class: 'chooser' });
const walletSwitch = h(
  'button',
  {
    type: 'button',
    class: 'secondary',
    hidden: 'true',
    onclick: () => void recoverWithWallet({ switching: true }),
  },
  'Use a different wallet or account',
);

const shortAddress = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;

let lastOwner: string | null = null;
/** The recovery key from the last signature: in memory only, gone when the wallet is changed. */
let recoveryRoot: Hex32 | null = null;

async function recoverWithWallet(
  pick: { wallet?: FoundWallet; switching?: boolean } = {},
) {
  walletResults.replaceChildren();
  walletChooser.replaceChildren();
  if (pick.switching && !pick.wallet) {
    // Forget the last wallet completely: what was found, which address, and what it signed. The
    // recovery key is only ever held while a scan runs and is not kept anywhere.
    setWalletStatus('');
    walletSwitch.setAttribute('hidden', 'true');
    recoveryRoot = null;
    void resetBch();
  }
  const wallets = pick.wallet ? [pick.wallet] : await discoverWallets();
  if (wallets.length === 0) {
    setWalletStatus(
      location.protocol === 'file:'
        ? 'No browser wallet was found. This page was opened as a local file, and browsers do not let wallet extensions run on local files unless you allow it. Open the page from its web (IPFS) address, or turn on "Allow access to file URLs" in your wallet extension\'s settings and reload, or load a recovery file below.'
        : 'No browser wallet was found. Open this page in a browser with a wallet extension, or load a recovery file below.',
    );
    return;
  }
  if (wallets.length > 1) {
    setWalletStatus('Choose the wallet to recover with:');
    walletChooser.replaceChildren(
      ...wallets.map((wallet) =>
        h(
          'button',
          {
            type: 'button',
            class: 'secondary',
            onclick: () =>
              void recoverWithWallet({
                wallet,
                switching: pick.switching ?? false,
              }),
          },
          wallet.name,
        ),
      ),
    );
    return;
  }
  const provider = wallets[0]!.provider;
  walletButton.setAttribute('disabled', 'true');
  setWalletStatus('Sign the Ferry recovery message in your wallet…');
  try {
    const { owner, signature } = await signRecoveryKey(provider, {
      chooseAccount: pick.switching === true,
    });
    const same =
      pick.switching === true &&
      lastOwner !== null &&
      lastOwner.toLowerCase() === owner.toLowerCase();
    lastOwner = owner;
    const sameNote =
      ' Your wallet gave the same account as before. To use another, switch to it inside your wallet (or disconnect this page in its connected-sites settings), then press the button again.';
    setWalletStatus(
      `Scanning swaps for ${shortAddress(owner)}…${same ? sameNote : ''}`,
    );
    walletButton.textContent = 'Scanning…';
    const root = deriveRecoveryRoot(signature);
    recoveryRoot = root;
    const result = await scanWalletSwaps({
      root,
      owner,
      chains: walletRecoveryChains(),
      concurrency: SCAN_CONCURRENCY,
      readLock: politeLockReader(),
      onProgress: (progress) => {
        walletButton.textContent = `Scanning… ${progress.scanned} checked, ${progress.found} found`;
      },
    });
    const total = result.forward.length + result.reverse.length;
    const openRefunds = result.forward.filter(
      (swap) => swap.status === 'locked',
    );
    const openClaims = result.reverse.filter(
      (swap) => swap.status === 'locked',
    );
    const open = openRefunds.length + openClaims.length;
    if (result.errors.length > 0) {
      setWalletStatus(
        `Some chains could not be read: ${result.errors.map((item) => item.chain).join(', ')}. The free public servers may be busy: press Recover with wallet again in a minute.`,
      );
    } else if (total === 0) {
      setWalletStatus(
        `No Ferry locks were found for ${shortAddress(owner)}.${same ? sameNote : ''}`,
      );
    } else {
      setWalletStatus(
        `Swaps found for ${shortAddress(owner)}.${same ? sameNote : ''}`,
      );
    }
    if (total > 0) {
      walletResults.replaceChildren(
        open > 0
          ? h(
              'div',
              {},
              h('h4', {}, `Needs your action (${open})`),
              h(
                'ul',
                { class: 'rows' },
                ...openClaims.map((swap) =>
                  swapRow(swap, provider, 'claim', root),
                ),
                ...openRefunds.map((swap) =>
                  swapRow(swap, provider, 'refund', root),
                ),
              ),
            )
          : h(
              'p',
              { class: 'status ok', 'data-testid': 'nothing-to-recover' },
              'Nothing to recover: every swap found for this wallet is finished.',
            ),
      );
    }
  } catch (error) {
    setWalletStatus(
      error instanceof Error
        ? error.message
        : 'The wallet scan did not finish.',
    );
  } finally {
    walletButton.removeAttribute('disabled');
    walletButton.textContent = 'Recover with wallet';
    walletSwitch.removeAttribute('hidden');
  }
}

// ---- Recover from your Bitcoin Cash wallet: find the locks it made that were never paid out ----

const bchStatus = h('p', { class: 'status', role: 'status' });
/** The pairing window. Escape, a click outside it or Cancel ends the pairing. */
const bchDialog = h('dialog', {
  class: 'pairing',
  'aria-labelledby': 'pairing-title',
  oncancel: (event: Event) => {
    event.preventDefault();
    void resetBch();
  },
  onclick: (event: Event) => {
    // Only the backdrop reports the dialog itself as the target: its content fills it.
    if (event.target === bchDialog) void resetBch();
  },
});

function closePairing() {
  if (bchDialog.open) bchDialog.close();
  bchDialog.replaceChildren();
}
const bchResults = h('div', { 'data-testid': 'bch-wallet-results' });
const bchAddresses = pasteInput({
  id: 'bch-addresses',
  placeholder: 'bitcoincash:… (separate several with spaces or commas)',
  'aria-label': 'Bitcoin Cash addresses',
});
const bchRescueKey = pasteInput({
  id: 'bch-rescue-key',
  placeholder: '0x… or the contents of ferry-rescue-key.txt',
  'aria-label': 'Rescue key',
});
const bchRescueFile = h('input', {
  id: 'bch-rescue-file',
  type: 'file',
  accept: '.txt,text/plain',
  'aria-label': 'Rescue key file',
  onchange: async (event: Event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) bchRescueKey.value = await file.text();
  },
});
const bchConnect = h(
  'button',
  { type: 'button', class: 'outline', onclick: () => void scanByWallet() },
  'Scan Bitcoin Cash wallet',
);
const bchPasteScan = h(
  'button',
  { type: 'button', class: 'outline', onclick: () => void scanByPaste() },
  'Scan addresses',
);

let pairing: WizardPairing | null = null;
/** Goes up whenever the section is cleared, so a stale scan never writes into it. */
let bchRun = 0;

async function resetBch() {
  bchRun += 1;
  const open = pairing;
  pairing = null;
  closePairing();
  bchResults.replaceChildren();
  bchStatus.textContent = '';
  bchConnect.removeAttribute('disabled');
  bchPasteScan.removeAttribute('disabled');
  await open?.disconnect();
}

/**
 * The keys to try: a pasted rescue key, and the key from the EVM signature if one was made.
 * None is fine: the scan then lists open locks only. Null when the pasted text holds no key.
 */
function bchRoots(): Hex32[] | null {
  const roots: Hex32[] = [];
  const pasted = bchRescueKey.value.trim();
  if (pasted) {
    const key = parseRescueKey(pasted);
    if (!key) {
      bchStatus.textContent =
        'No rescue key was found in that text. Paste the key (0x followed by 64 characters), or the whole ferry-rescue-key.txt file.';
      return null;
    }
    roots.push(key);
  }
  if (recoveryRoot) roots.push(recoveryRoot);
  return roots;
}

function bchUrls(): readonly string[] {
  const own = bchServer.value.trim();
  return own ? [own] : FULCRUM_URLS.mainnet;
}

async function runBchScan(
  run: number,
  roots: readonly Hex32[],
  addresses: (source: BchSource) => Promise<string[]>,
) {
  const say = (text: string) => {
    if (run === bchRun) bchStatus.textContent = text;
  };
  bchConnect.setAttribute('disabled', 'true');
  bchPasteScan.setAttribute('disabled', 'true');
  let source: Awaited<ReturnType<typeof connectBchSource>> | null = null;
  try {
    source = await connectBchSource(bchUrls());
    const bytecodes = await addresses(source);
    if (bytecodes.length === 0) {
      say('None of these addresses has any history.');
      return;
    }
    const readLock = politeLockReader();
    const chains = walletRecoveryChains();
    const result = await scanBchLocks({
      roots,
      counterLock: (hashLock) => solverLockState(hashLock, chains, readLock),
      bytecodes,
      source,
      onProgress: say,
    });
    if (run !== bchRun) return;
    showBchLocks(result.locks, result.unmatched, roots.length > 0);
    const more = result.truncated
      ? ' Only the newest transactions were read: paste just the address the swap was paid from to look further.'
      : '';
    say(
      result.locks.length === 0 && result.unmatched.length === 0
        ? `No open Ferry locks were found on ${bytecodes.length} address(es)${roots.length > 0 ? ', and none made with the key(s) given' : ''}.${more}`
        : `Checked ${bytecodes.length} address(es).${more}`,
    );
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
  } finally {
    source?.close();
    if (run === bchRun) {
      bchConnect.removeAttribute('disabled');
      bchPasteScan.removeAttribute('disabled');
    }
  }
}

async function scanByPaste() {
  await resetBch();
  const roots = bchRoots();
  if (!roots) return;
  const { bytecodes, invalid } = parseAddressList(bchAddresses.value);
  if (invalid.length > 0 || bytecodes.length === 0) {
    bchStatus.textContent =
      invalid.length > 0
        ? `Not Bitcoin Cash mainnet addresses: ${invalid.join(', ')}`
        : 'Paste at least one Bitcoin Cash address.';
    return;
  }
  await runBchScan(bchRun, roots, async () => bytecodes);
}

async function scanByWallet() {
  await resetBch();
  if (bchRoots() === null) return;
  const run = bchRun;
  bchConnect.setAttribute('disabled', 'true');
  try {
    const current = startWizardPairing();
    pairing = current;
    bchDialog.replaceChildren(
      h(
        'div',
        { class: 'pairing-body' },
        h('h2', { id: 'pairing-title' }, 'Connect your Bitcoin Cash wallet'),
        h(
          'p',
          { class: 'muted' },
          'Scan this code with Paytaca or Selene. This page only reads the wallet addresses and never asks it to sign.',
        ),
        h('img', {
          class: 'qr',
          src: current.qrImage,
          alt: 'WizardConnect pairing code',
        }),
        h('p', { class: 'status', role: 'status' }, 'Waiting for your wallet…'),
        h(
          'div',
          { class: 'pairing-actions' },
          copyButton('Copy pairing link', current.uri),
          h(
            'button',
            {
              type: 'button',
              class: 'secondary',
              onclick: () => void resetBch(),
            },
            'Cancel',
          ),
        ),
      ),
    );
    bchDialog.showModal();
    const wallet = await current.ready;
    if (run !== bchRun) return;
    closePairing();
    // Read the keys now, so one pasted while pairing counts.
    const roots = bchRoots();
    if (!roots) return;
    await runBchScan(run, roots, async (source) => {
      const used = await walkWalletAddresses(
        wallet.getPubkey,
        source,
        (checked) => {
          if (run === bchRun)
            bchStatus.textContent = `Checking ${wallet.walletName}'s addresses (${checked})…`;
        },
      );
      // The addresses are all this page needs: disconnect, so nothing stays paired.
      await current.disconnect();
      return used;
    });
  } catch (error) {
    if (run === bchRun) {
      closePairing();
      bchStatus.textContent =
        error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (run === bchRun) {
      await pairing?.disconnect();
      pairing = null;
      bchConnect.removeAttribute('disabled');
    }
  }
}

function bchLockRow(lock: ScannedLock): HTMLElement {
  const amount = `${(Number(lock.swap.terms.tokenAmount) / 100).toFixed(2)} ${lock.swap.terms.token}`;
  const height = lock.swap.terms.refundHeight.toLocaleString('en-US');
  const result = h('span', { class: 'status' });
  const cells: Child[] = [
    h(
      'div',
      { class: 'row-head' },
      h('span', { class: 'row-name' }, `Bitcoin Cash · ${amount}`),
      h(
        'span',
        { class: 'row-state' },
        lock.state === 'waiting'
          ? `Refund at block ${height} (now ${lock.tipHeight.toLocaleString('en-US')})`
          : lock.state === 'paid'
            ? 'Already paid to you on the EVM chain'
            : lock.state === 'unchecked'
              ? 'Not checked yet'
              : 'Refund is available',
      ),
    ),
  ];
  const refund = lock.refund;
  if (refund) {
    cells.push(
      h(
        'button',
        {
          type: 'button',
          class: 'pill small',
          onclick: async () => {
            result.textContent = 'Sending…';
            try {
              const txid = await broadcastBchTx(
                'mainnet',
                refund.txHex,
                bchServer.value.trim() || undefined,
              );
              result.textContent = `Sent. Transaction id: ${txid}`;
            } catch (error) {
              result.textContent =
                error instanceof Error ? error.message : String(error);
            }
          },
        },
        'Send the refund (no signature needed)',
      ),
      result,
      h(
        'details',
        {},
        h('summary', {}, 'Send it yourself'),
        h('pre', { class: 'wrap' }, refund.txHex),
        copyButton('Copy transaction', refund.txHex),
      ),
    );
  } else if (lock.state === 'paid') {
    cells.push(
      note(
        'You were paid for this swap, so this Bitcoin Cash now belongs to the solver. There is nothing for you to refund.',
        'warn',
      ),
    );
  } else if (lock.state === 'unchecked') {
    cells.push(
      note(
        'Not every EVM chain could be read, so the page cannot tell whether you were already paid. No refund is offered until it can: scan again in a minute.',
        'warn',
      ),
    );
  } else if (lock.problem) {
    cells.push(note(`The refund could not be built. ${lock.problem}`, 'bad'));
  }
  return h('li', { class: 'row' }, ...cells);
}

function unmatchedRow(lock: UnmatchedLock): HTMLElement {
  const amount = `${(Number(lock.terms.tokenAmount) / 100).toFixed(2)} ${lock.terms.token}`;
  return h(
    'li',
    { class: 'row' },
    h(
      'div',
      { class: 'row-head' },
      h('span', { class: 'row-name' }, `Bitcoin Cash · ${amount}`),
      h(
        'span',
        { class: 'row-state' },
        `Open · refundable from block ${lock.terms.refundHeight.toLocaleString('en-US')}`,
      ),
    ),
    h(
      'a',
      {
        href: bchExplorerTxUrl('mainnet', lock.txid),
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      'View the lock transaction',
    ),
  );
}

function showBchLocks(
  locks: ScannedLock[],
  unmatched: UnmatchedLock[],
  hadKey: boolean,
) {
  const open = locks.filter((lock) => lock.state !== 'finished');
  const parts: Child[] = [];
  if (open.length > 0) {
    parts.push(
      h('h4', {}, `Bitcoin Cash locks still open (${open.length})`),
      h('ul', { class: 'rows' }, ...open.map(bchLockRow)),
    );
  }
  if (unmatched.length > 0) {
    parts.push(
      h(
        'h4',
        {},
        `Open locks that need ${hadKey ? 'another key' : 'a key'} (${unmatched.length})`,
      ),
      h('ul', { class: 'rows' }, ...unmatched.map(unmatchedRow)),
      note(
        `${hadKey ? 'The key(s) given did not make these locks. ' : ''}To refund them, paste your saved rescue key above, or sign with the EVM wallet used for the swap ("Recover with wallet"), then scan again. Or load the swap's recovery file below. If you have none of these, open the Ferry website in the browser you swapped in.`,
        'warn',
      ),
    );
  }
  if (parts.length === 0 && locks.length > 0) {
    parts.push(
      h(
        'p',
        { class: 'status ok' },
        `Nothing to recover: all ${locks.length} Bitcoin Cash lock(s) found are finished.`,
      ),
    );
  }
  bchResults.replaceChildren(...(parts as Node[]));
}

const DOCS = 'https://ferry.incepture.dev/docs/recovery';

root.append(
  h(
    'header',
    { class: 'top' },
    h(
      'div',
      {},
      h('h1', {}, 'Recover a Swap'),
      h(
        'p',
        { class: 'sub' },
        'Claim or refund an atomic swap directly from your recovery file, independent of any server. ',
        h(
          'a',
          { href: DOCS, target: '_blank', rel: 'noopener noreferrer' },
          'How recovery works',
        ),
      ),
    ),
    h(
      'a',
      {
        class: 'back',
        href: 'https://ferry.incepture.dev/',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      '← Back to Swap',
    ),
  ),
  h(
    'section',
    { class: 'card wallet', 'data-testid': 'recover-with-wallet' },
    h('h2', {}, 'Recover with your wallet'),
    h(
      'p',
      { class: 'muted' },
      'Sign one fixed message with your EVM wallet. Ferry derives the swap secrets locally and scans every chain; the signature cannot move funds.',
    ),
    walletButton,
    walletSwitch,
    walletStatus,
    walletChooser,
    walletResults,
    h(
      'div',
      { class: 'bch-part', 'data-testid': 'recover-from-bch' },
      h('h3', {}, 'Recover from your Bitcoin Cash wallet'),
      h(
        'p',
        { class: 'muted' },
        'Finds Ferry locks your Bitcoin Cash wallet made that were never paid out, and refunds them after their refund height. Pairs over WizardConnect and only reads addresses. No EVM wallet is needed.',
      ),
      bchConnect,
      bchDialog,
      h(
        'div',
        { class: 'more' },
        h(
          'p',
          { class: 'muted more-title' },
          'Rescue key, or scan pasted addresses',
        ),
        h(
          'label',
          { for: 'bch-rescue-key' },
          'Rescue key, if you swapped without an EVM wallet (never sent or stored)',
        ),
        h('div', { class: 'field' }, bchRescueKey, bchRescueFile),
        h(
          'label',
          { for: 'bch-addresses' },
          'Addresses the swaps were paid from',
        ),
        h('div', { class: 'field' }, bchAddresses, bchPasteScan),
        h(
          'p',
          { class: 'muted' },
          'With an EVM wallet, press "Recover with wallet" first. With no key, the scan still lists your open locks.',
        ),
      ),
      bchStatus,
      bchResults,
    ),
  ),
  h(
    'section',
    { class: 'card' },
    h('h2', {}, 'Load Recovery File'),
    dropzone,
    h('div', { class: 'field' }, fileText, loadButton),
  ),
  h(
    'details',
    { class: 'card servers' },
    h('summary', {}, 'Use different servers (optional)'),
    h('label', {}, 'EVM endpoint ', evmEndpoint),
    h('label', {}, 'Bitcoin Cash server ', bchServer),
    h(
      'button',
      { type: 'button', class: 'secondary', onclick: () => void check() },
      'Check again',
    ),
  ),
  outputHeading,
  output,
  h(
    'section',
    { class: 'card info' },
    h(
      'h2',
      {},
      h('span', { class: 'i', 'aria-hidden': 'true' }, 'i'),
      'What is a recovery file?',
    ),
    h(
      'p',
      { class: 'muted' },
      'A recovery file is a local JSON backup created when you start a swap. It holds the contract addresses, lock scripts, refund deadlines and secret hash. Ferry is non-custodial: the contracts, not this page or any solver, hold your funds, and a refund after the deadline needs nobody’s permission.',
    ),
    h(
      'p',
      { class: 'muted' },
      'This page is a single file with no installation. It needs no Ferry website and no solver: it reads public blockchain servers directly. Nothing leaves it except those reads and the transactions you choose to send, and your recovery file stays on your computer.',
    ),
  ),
);
