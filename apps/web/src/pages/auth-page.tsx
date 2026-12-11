import { useState, type FormEvent } from 'react';
import { Loader2, Waypoints } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input, Label } from '../components/ui/input';
import { useAuth } from '../lib/auth';
import { errorMessage } from '../lib/format';

type Mode = 'login' | 'register';

interface FieldErrors {
  name?: string;
  organizationName?: string;
  email?: string;
  password?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Sign-in / create-account screen shown when there is no session.
 * Registering creates the user together with their first organization.
 */
export function AuthPage({
  dir,
  onToggleDir,
}: {
  dir: 'ltr' | 'rtl';
  onToggleDir: () => void;
}) {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<Mode>('login');
  const [name, setName] = useState('');
  const [organizationName, setOrganizationName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const switchMode = (next: Mode) => {
    setMode(next);
    setFieldErrors({});
    setFormError(null);
  };

  const validate = (): boolean => {
    const errors: FieldErrors = {};
    if (mode === 'register') {
      if (!name.trim()) errors.name = 'Enter your name.';
      else if (name.trim().length > 120) errors.name = 'Name must be 120 characters or fewer.';
      if (!organizationName.trim()) errors.organizationName = 'Enter your organization name.';
      else if (organizationName.trim().length > 120)
        errors.organizationName = 'Organization name must be 120 characters or fewer.';
      if (password.length < 12) errors.password = 'Password must be at least 12 characters.';
    } else if (!password) {
      errors.password = 'Enter your password.';
    }
    if (!EMAIL_PATTERN.test(email.trim())) errors.email = 'Enter a valid email address.';
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (!validate()) return;
    setSubmitting(true);
    try {
      if (mode === 'login') {
        await login(email.trim(), password);
      } else {
        await register({
          name: name.trim(),
          email: email.trim(),
          password,
          organizationName: organizationName.trim(),
        });
      }
      // On success the auth context swaps this screen for the console.
    } catch (cause) {
      setFormError(errorMessage(cause, 'Could not sign in. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  };

  const field = (
    id: keyof FieldErrors,
    label: string,
    input: React.ReactNode,
  ) => (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {input}
      {fieldErrors[id] && (
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
          {fieldErrors[id]}
        </p>
      )}
    </div>
  );

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="flex items-center justify-between px-4 py-4 sm:px-6">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-fuchsia-500 text-primary-foreground">
            <Waypoints className="size-5" aria-hidden />
          </span>
          <span className="leading-tight">
            <span className="block font-bold tracking-tight">AgentFlow AI</span>
            <span className="block text-xs text-muted-foreground">Agent platform console</span>
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onToggleDir}
          aria-label="Toggle text direction between left-to-right and right-to-left"
        >
          {dir === 'ltr' ? 'Switch to RTL' : 'Switch to LTR'}
        </Button>
      </header>

      <main className="flex flex-1 items-start justify-center px-4 py-8 sm:items-center">
        <div className="w-full max-w-md space-y-6">
          <div className="space-y-2 text-center">
            <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
              {mode === 'login' ? 'Welcome back' : 'Create your workspace'}
            </h1>
            <p className="text-sm text-muted-foreground">
              {mode === 'login'
                ? 'Sign in to manage your agents and conversations.'
                : 'Create an account and your first organization in one step.'}
            </p>
          </div>

          <Card>
            <CardHeader>
              <div
                role="tablist"
                aria-label="Authentication mode"
                className="grid grid-cols-2 rounded-md bg-muted p-1"
              >
                {(
                  [
                    ['login', 'Sign in'],
                    ['register', 'Create account'],
                  ] as [Mode, string][]
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={mode === value}
                    onClick={() => switchMode(value)}
                    className={
                      mode === value
                        ? 'rounded-sm bg-background px-3 py-1.5 text-sm font-medium shadow-sm'
                        : 'rounded-sm px-3 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground'
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
              <CardTitle className="sr-only">
                {mode === 'login' ? 'Sign in' : 'Create account'}
              </CardTitle>
              <CardDescription className="sr-only">
                {mode === 'login'
                  ? 'Enter your email and password.'
                  : 'Enter your details to create an account and organization.'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={onSubmit} noValidate className="space-y-4">
                {mode === 'register' && (
                  <>
                    {field(
                      'name',
                      'Your name',
                      <Input
                        id="name"
                        autoComplete="name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        aria-invalid={Boolean(fieldErrors.name)}
                        aria-describedby={fieldErrors.name ? 'name-error' : undefined}
                        placeholder="Ada Lovelace"
                      />,
                    )}
                    {field(
                      'organizationName',
                      'Organization name',
                      <Input
                        id="organizationName"
                        autoComplete="organization"
                        value={organizationName}
                        onChange={(e) => setOrganizationName(e.target.value)}
                        aria-invalid={Boolean(fieldErrors.organizationName)}
                        aria-describedby={
                          fieldErrors.organizationName ? 'organizationName-error' : undefined
                        }
                        placeholder="Acme Inc."
                      />,
                    )}
                  </>
                )}
                {field(
                  'email',
                  'Email',
                  <Input
                    id="email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    aria-invalid={Boolean(fieldErrors.email)}
                    aria-describedby={fieldErrors.email ? 'email-error' : undefined}
                    placeholder="you@company.com"
                  />,
                )}
                {field(
                  'password',
                  'Password',
                  <Input
                    id="password"
                    type="password"
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-invalid={Boolean(fieldErrors.password)}
                    aria-describedby={fieldErrors.password ? 'password-error' : undefined}
                    placeholder={mode === 'register' ? 'At least 12 characters' : 'Your password'}
                  />,
                )}

                {formError && (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                  >
                    {formError}
                  </p>
                )}

                <Button type="submit" className="w-full" disabled={submitting}>
                  {submitting && <Loader2 className="animate-spin" aria-hidden />}
                  {mode === 'login' ? 'Sign in' : 'Create account'}
                </Button>
              </form>
            </CardContent>
          </Card>

          <p className="text-center text-xs text-muted-foreground">
            Your agents and conversations are scoped to your organization and never shared across
            workspaces.
          </p>
        </div>
      </main>
    </div>
  );
}
