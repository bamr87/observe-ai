// One made-up credential per format that must never be stored. Built at run
// time, so no scanner takes this file for a leak. The server's own tests and
// the stack's smoke test both use it.
const A = (n) => 'aB3'.repeat(Math.ceil(n / 3)).slice(0, n)

export const SECRETS = {
  'anthropic-key': `sk-ant-${A(40)}`,
  'api-key': `sk-proj-${A(40)}`,
  'github-token': `ghp_${A(36)}`,
  'gitlab-token': `glpat-${A(20)}`,
  'slack-token': `xoxb-${A(30)}`,
  'aws-key-id': `AKIA${'A1'.repeat(8)}`,
  'google-key': `AIza${A(35)}`,
  'npm-token': `npm_${A(36)}`,
  'hugging-face-token': `hf_${A(34)}`,
  'stripe-key': `sk_live_${A(24)}`,
  'observe-ai-token': `oai_${'a1b2c3'.repeat(2)}_${A(43)}`,
  jwt: `eyJ${A(20)}.${A(30)}.${A(30)}`,
  'private-key': `-----BEGIN RSA PRIVATE KEY-----\n${A(64)}\n-----END RSA PRIVATE KEY-----`,
}

/** Text around a secret, and the part of it that must be gone. */
export const IN_CONTEXT = [
  ['Authorization: Bearer abcdefghijklmnop1234', 'abcdefghijklmnop'],
  ['postgres://app:hunter2@db:5432/x', 'hunter2'],
  ['DATABASE_PASSWORD=correcthorsebattery', 'correcthorse'],
  ['export API_KEY="abcdefghijkl"', 'abcdefghijkl'],
  ['{\\"client_secret\\": \\"zzzzyyyyxxxx\\"}', 'zzzzyyyy'],
  ["password: 'opensesame1'", 'opensesame1'],
]
