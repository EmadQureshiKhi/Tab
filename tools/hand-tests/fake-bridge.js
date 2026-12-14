// Fake ME Pass container for testing the page without a phone. Loaded only with ?fakebridge=<mode>.
// It installs a real channel name, so the page's normal send and callback code runs unchanged.
// Nothing here signs anything; the "signed" answers point at a public testnet transaction.
//
// Modes:
//   1          window.jsToApp.postMessage; answers in 0.8 s (getUserInfo as an object, sendAuthSign as a JSON string)
//   flutter    window.flutter_inappwebview.callHandler; returns a promise and answers in 0.8 s
//   txbytes    like 1, but txnData is the base64 bytes of a real testnet transaction
//   nomethodid like 1, but the answers carry no methodId
//   late       like 1, but answers 2 s after the page's timeout
//   silent     never answers

// A real, public testnet MsgExecuteContract (height 5814498): hash and raw bytes.
const REAL_TESTNET_HASH = '1FE23E5C6C1499D913F3F81C25AED20A5FE1E5D6A5826B5FE0B1E1DABB06996E';
const REAL_TESTNET_TX_BASE64 =
  'CrIBCq8BCiQvY29zbXdhc20ud2FzbS52MS5Nc2dFeGVjdXRlQ29udHJhY3QShgEKKW1lMTRha3Vya3N5NGhtcW43dHh2cjM0Z3E4bGt2a2tyZWM0N3g1bXo3Ej1tZTFtZ3QzNzJ0NnZqbXhwYXg1Mzc0Nnl3Y2VjdW03d2cweWU1cHRhZjQycmp3YXQ5cWNxbmhxc2ZlYWN4Ghp7ImZvcmNlX2Nsb3NlIjp7ImNpZCI6MTB9fRJnClAKRgofL2Nvc21vcy5jcnlwdG8uc2VjcDI1NmsxLlB1YktleRIjCiECWcMeYRe70s6BsZ8MLxaAb84DRu7iL14Np8laqWlLbzISBAoCCAEYRBITCg0KBHVtZWMSBTEwMDAwEKO/HBpAAXYcDxutODfh9Xu2eTvArBGebSaNbARN8Ib5E+IXYjQVt5sPDoQ9IK+c5d4qqCn8b4ObUOb08hxpTS6AjGFw6w==';

export function install(mode, { timeoutS, meAddressFromBytes }) {
  const fakeAddress = meAddressFromBytes(new Uint8Array(20).fill(0x11));
  const answerDelay = mode === 'late' ? (timeoutS + 2) * 1000 : 800;

  function answer(payloadText) {
    if (mode === 'silent') return;
    let req;
    try {
      req = JSON.parse(payloadText);
    } catch {
      return;
    }
    const { method, params = {} } = req;
    const methodId = mode === 'nomethodid' ? undefined : params.methodId;
    setTimeout(() => {
      if (typeof window.MeConnect !== 'function') return;
      if (method === 'getUserInfo') {
        window.MeConnect({
          method: 'getUserInfo',
          params: {
            result: true,
            methodId,
            token: 'FAKE-SESSION-TOKEN-not-real-0123456789',
            way: 'ANDROID',
            langH5: 'en_US',
            address: fakeAddress,
            nation: 'KEN',
            authNation: 'KEN',
            authStatus: 'ADVANCED_AUTH',
            level: '1',
          },
        });
      } else if (method === 'sendAuthSign') {
        const txnData = mode === 'txbytes' ? REAL_TESTNET_TX_BASE64 : REAL_TESTNET_HASH;
        window.MeConnect(JSON.stringify({ method: 'sendAuthSign', params: { result: true, methodId, authSignResult: 'SUCCESS', txnData } }));
      } else {
        window.MeConnect({ method, params: { result: false, methodId, code: 'APP_BRIDGE_ERROR', message: 'fake bridge: method not simulated' } });
      }
    }, answerDelay);
  }

  if (mode === 'flutter') {
    window.flutter_inappwebview = {
      callHandler(name, payloadText) {
        if (name !== 'jsToApp') return Promise.reject(new Error(`fake bridge: unknown handler ${name}`));
        answer(payloadText);
        return Promise.resolve(true);
      },
    };
  } else {
    window.jsToApp = {
      postMessage(payloadText) {
        answer(payloadText);
      },
    };
  }

  // The container's own share trigger, to check the page ignores it cleanly.
  if (mode !== 'silent') {
    setTimeout(() => {
      if (typeof window.MeConnect === 'function') window.MeConnect({ type: 'MeShare' });
    }, 1200);
  }
}
