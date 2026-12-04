import { probeImsg } from './imsg.mjs';

try {
  const result = await probeImsg({
    binary: process.env.MESS_IMSG_BIN,
    sshHost: process.env.MESS_IMSG_SSH_HOST,
  });
  console.log(JSON.stringify(result));
  if (result.chats !== 'available' || result.history === 'unavailable' ||
      result.history === 'authorization-required') process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ reason: 'probe-failed' }));
  process.exitCode = 1;
}
