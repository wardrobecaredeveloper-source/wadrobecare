const { spawn } = require('child_process');
const child = spawn('node', ['/home/z/my-project/extracted/node_modules/next/dist/bin/next', 'dev', '-p', '3000', '-H', '0.0.0.0'], {
  cwd: '/home/z/my-project/extracted',
  env: {
    ...process.env,
    DATABASE_URL: 'postgresql://postgres.msaqfdjwizvzdjnpzkvg:Onyemanelso@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?pgbouncer=true',
    NEXTAUTH_SECRET: 'wardrobecare-2026-secret-key-xyz123-abc789',
    NEXTAUTH_URL: 'http://localhost:3000',
    ADMIN_ACCESS_PATH: '/wardrobe-hq-9xk2',
  },
  stdio: 'inherit',
});
child.on('exit', (code, sig) => console.log('Exit:', code, sig));
