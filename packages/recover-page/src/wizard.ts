import { initiateDappRelay } from '@wizardconnect/core';
import { DappConnectionManager } from '@wizardconnect/dapp';
import qrcode from 'qrcode-generator';

export interface WizardPairing {
  /** The pairing link, for a wallet on this device or for pasting. */
  uri: string;
  /** The pairing code as an image (a data URL). */
  qrImage: string;
  /** Resolves once the wallet has connected and shared its keys. */
  ready: Promise<{
    walletName: string;
    getPubkey: (childIndex: number, index: bigint) => Uint8Array | undefined;
  }>;
  /** Tell the wallet, close the relay and forget everything. */
  disconnect(): Promise<void>;
}

function qrImageOf(text: string): string {
  const code = qrcode(0, 'L');
  code.addData(text, 'Alphanumeric');
  code.make();
  return code.createDataURL(5, 12);
}

/**
 * Pair a Bitcoin Cash wallet over WizardConnect. Nothing is stored: each pairing is new, and
 * disconnecting leaves nothing behind. This page only reads the wallet's public keys; it never
 * asks it to sign.
 */
export function startWizardPairing(): WizardPairing {
  const manager = new DappConnectionManager('Ferry recovery', undefined, {
    session: false,
  });
  let fail: (reason: Error) => void = () => undefined;
  const ready: WizardPairing['ready'] = new Promise((resolve, reject) => {
    fail = reject;
    manager.on('walletready', () => {
      resolve({
        walletName: manager.walletName ?? 'Bitcoin Cash wallet',
        getPubkey: (child, index) => manager.getPubkey(child, index),
      });
    });
    manager.on('disconnect', (_reason, message) => {
      reject(new Error(message || 'The wallet disconnected.'));
    });
  });
  const relay = initiateDappRelay((payload) => {
    manager.updateConnection(payload.client, payload.status);
  }, {});
  manager.attachRelay(relay);
  let closed = false;
  return {
    uri: relay.uri,
    qrImage: qrImageOf(relay.qrUri),
    ready,
    async disconnect() {
      if (closed) return;
      closed = true;
      fail(new Error('Disconnected.'));
      await manager.sendDisconnect().catch(() => undefined);
      relay.cleanup();
      manager.destroy();
    },
  };
}
