export function createSharedAuthStateLoader(load) {
  if (typeof load !== 'function') {
    throw new TypeError('The auth-state loader must be a function.');
  }

  let statePromise;

  function loadSharedAuthState() {
    if (!statePromise) {
      const pendingLoad = Promise.resolve().then(load);
      statePromise = pendingLoad;

      pendingLoad.catch(() => {
        if (statePromise === pendingLoad) statePromise = undefined;
      });
    }

    return statePromise;
  }

  loadSharedAuthState.reset = () => {
    statePromise = undefined;
  };

  return loadSharedAuthState;
}

export function getAuthRecoveryAction(statusCode, loggedOutCode) {
  return statusCode === loggedOutCode ? 'reset' : 'reconnect';
}

export function isPairingReadyForPhoneCode(qr, registered) {
  return !registered && typeof qr === 'string' && qr.length > 0;
}
