'use strict';
// electron-builder afterPack: macOS 패키지에 Widevine 운영 VMP 서명(castLabs EVS)을 넣는다.
// VMP 서명은 Apple 코드 서명보다 먼저여야 해서 서명 전 단계인 afterPack에서 한다.
// 필요: pip install castlabs-evs, EVS 계정 로그인. EVS_PYTHON으로 파이썬 경로를 바꿀 수 있다.
const { execFileSync } = require('child_process');

module.exports = async function evsSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const python = process.env.EVS_PYTHON || 'python3';
  const run = (cmd) => execFileSync(python, ['-m', 'castlabs_evs.vmp', '-n', cmd, context.appOutDir], { stdio: 'inherit' });
  run('sign-pkg');
  run('verify-pkg');
};
