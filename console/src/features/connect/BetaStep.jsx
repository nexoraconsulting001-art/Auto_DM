import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Badge, Banner, Button, FieldGroup, TextField } from '../../design/index.jsx';
import { api } from '../../lib/api/index.js';
import { useForm } from '../../lib/forms.js';
import { BETA_COPY, betaSteps, checkBeta, showBeta } from './beta.js';
import './connect.css';

export const BETA_KEY = ['instagram-beta'];

/** The beta setting and this business's request. A server without the beta answers an error, which means no beta step. */
export function useBeta() {
  return useQuery({ queryKey: BETA_KEY, queryFn: () => api.instagramBeta.get(), retry: false });
}

function JoinForm({ initial, onDone }) {
  // The consent box is never ticked for the person: it starts false and only their own tick changes it.
  const form = useForm({ igUsername: initial?.igUsername ?? '', phone: initial?.phone ?? '', marketingConsent: false });
  async function submit(event) {
    event.preventDefault();
    const found = checkBeta(form.values);
    if (Object.keys(found).length) return form.reject(found);
    return form.run(async () => {
      onDone(await api.instagramBeta.join({ igUsername: form.values.igUsername.trim(), phone: form.values.phone.trim(), marketingConsent: form.values.marketingConsent === true }));
    });
  }
  return (
    <form className="p7-stack" onSubmit={submit} noValidate data-testid="beta-form">
      {form.message && <Banner tone="bad">{form.message}</Banner>}
      <FieldGroup>
        <TextField label="Instagram username" hint="The professional account you sell or post from, such as @yourshop." autoComplete="off" autoCapitalize="none" {...form.field('igUsername')} />
        <TextField label="Phone or WhatsApp (optional)" hint="Only to reach you about the beta." inputMode="tel" autoComplete="tel" {...form.field('phone')} />
      </FieldGroup>
      <label className="beta-consent">
        <input type="checkbox" name="marketingConsent" checked={form.values.marketingConsent === true} onChange={(event) => form.set('marketingConsent', event.target.checked)} />
        <span>{BETA_COPY.consent}</span>
      </label>
      <Button type="submit" size="large" block loading={form.busy}>Join the beta</Button>
    </form>
  );
}

function NextSteps({ request, onConnect, connecting, canManage, onEdit }) {
  return (
    <div className="p7-stack" data-testid="beta-next">
      <div className="connect-head">
        <span>Your beta request</span>
        <Badge tone={request.status === 'tester_added' ? 'good' : 'neutral'}>{request.status === 'tester_added' ? 'Tester added' : 'Requested'}</Badge>
      </div>
      <ol className="beta-steps">
        {betaSteps(request).map((step) => <li key={step.text} data-done={step.done}>{step.text}</li>)}
      </ol>
      {canManage && onConnect && <Button size="large" block loading={connecting} onClick={onConnect}>Connect Instagram</Button>}
      {canManage && <Button variant="outline" onClick={onEdit}>Change my details</Button>}
    </div>
  );
}

/**
 * The beta step at "Connect Instagram" (BETA-STEP). While the platform's beta setting is on and Instagram is not
 * connected, this is shown instead of starting Meta's login: join the beta, then the next steps and the Connect button
 * (which works once Meta's tester invite is accepted). Otherwise `children`, the usual connect, is shown unchanged.
 * Pages that need no Instagram stay open meanwhile (`explore`), so this is never a dead end.
 */
export function BetaStep({ connection, canManage, onConnect, connecting, explore = '/products', children }) {
  const beta = useBeta();
  const queries = useQueryClient();
  const [editing, setEditing] = useState(false);
  if (beta.isPending) return null;
  if (!showBeta(beta.data, connection)) return children;
  const request = beta.data.request;
  return (
    <div className="p7-stack" data-testid="beta-step">
      <p>{BETA_COPY.intro}</p>
      {!canManage && !request && <p className="muted">Ask the owner or a manager to join the beta.</p>}
      {canManage && (!request || editing) && <JoinForm initial={request} onDone={(data) => { queries.setQueryData(BETA_KEY, data); setEditing(false); }} />}
      {request && !editing && <NextSteps request={request} onConnect={onConnect} connecting={connecting} canManage={canManage} onEdit={() => setEditing(true)} />}
      <p className="muted">{BETA_COPY.explore} <Link to={explore}>Go to products</Link></p>
    </div>
  );
}
