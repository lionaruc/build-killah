import { Button, Form, PasswordInput, Stack, TextInput } from '@carbon/react';
import { useState, type FormEvent } from 'react';
import { api, useAction } from '../api';
import { ErrorNotice } from '../components/ui';

export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run(() => api('/login', { method: 'POST', body: { username, password } }))) onLogin();
  };

  return (
    <main className="login">
      <Form onSubmit={submit}>
        <Stack gap={6}>
          <h1>Log in to Builder</h1>
          <ErrorNotice title="Could not log in" message={error} />
          <TextInput id="username" labelText="Username" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
          <PasswordInput id="password" labelText="Password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <Button type="submit" disabled={busy}>{busy ? 'Logging in' : 'Log in'}</Button>
        </Stack>
      </Form>
    </main>
  );
}
