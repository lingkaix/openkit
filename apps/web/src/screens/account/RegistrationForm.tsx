import { CompleteRegistrationRequestSchema } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCoreClient } from '../../app/core-client';
import { Button, Card, InlineAlert, TextField } from '../../primitives';

/** Complete an invitation without granting a session or retaining the recipient's credentials. */
export function RegistrationForm() {
  const client = useCoreClient();
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [complete, setComplete] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const validation = CompleteRegistrationRequestSchema.safeParse({
    code: code.trim(),
    name,
    password,
  });
  const ready = !pending && validation.success;
  const invalid = (field: 'code' | 'password') =>
    !validation.success && validation.error.issues.some((issue) => issue.path[0] === field);
  const nameTooLong =
    !validation.success &&
    validation.error.issues.some((issue) => issue.path[0] === 'name' && issue.code === 'too_big');
  const invalidCode = !!code && invalid('code');
  const invalidPassword = !!password && invalid('password');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready) return;
    const input = validation.data;
    setPending(true);
    setFailure(null);
    setCode('');
    setPassword('');
    try {
      const result = await client.auth.email.completeRegistration(input);
      if (result.success !== true) throw new Error();
      setName('');
      setComplete(true);
    } catch (error) {
      setFailure(
        error instanceof ApiCallError && error.status >= 400 && error.status < 500
          ? 'Couldn’t finish setup. Check your code or request a new one.'
          : 'Couldn’t confirm setup. Try signing in before requesting another code.'
      );
    } finally {
      input.code = '';
      input.name = '';
      input.password = '';
      setPending(false);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <header>
        <p className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">OpenKit</p>
        <h1 className="mt-1 text-title font-heading text-fg-strong">Set up your account</h1>
      </header>
      {complete ? (
        <p role="status">Account created. Sign in to continue.</p>
      ) : (
        <form aria-label="Set up your account" className="flex flex-col gap-3" onSubmit={submit}>
          <TextField
            label="Setup code"
            isInvalid={invalidCode}
            description={
              invalidCode
                ? 'Check the setup code. Enter all 43 characters exactly as sent.'
                : 'Enter the code your administrator sent separately.'
            }
            type="password"
            autoComplete="off"
            isRequired
            value={code}
            onChange={setCode}
            isDisabled={pending}
          />
          <TextField
            label="Name"
            isInvalid={nameTooLong}
            description={nameTooLong ? 'Name is too long. Use up to 256 characters.' : undefined}
            autoComplete="name"
            isRequired
            value={name}
            onChange={setName}
            isDisabled={pending}
          />
          <TextField
            label="New password"
            isInvalid={invalidPassword}
            description={
              invalidPassword
                ? 'Check the password length. Use 8 to 128 characters.'
                : 'Use 8 to 128 characters.'
            }
            type="password"
            autoComplete="new-password"
            isRequired
            value={password}
            onChange={setPassword}
            isDisabled={pending}
          />
          {failure ? <InlineAlert message={failure} /> : null}
          {pending ? <p role="status">Creating your account…</p> : null}
          <Button type="submit" size="lg" isDisabled={!ready}>
            Finish setup
          </Button>
        </form>
      )}
      <Button
        size="lg"
        variant={complete ? 'accent' : 'secondary'}
        isDisabled={pending}
        onPress={() => navigate('/', { replace: true })}
      >
        Sign in
      </Button>
    </Card>
  );
}
