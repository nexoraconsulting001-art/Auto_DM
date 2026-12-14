import { useState } from 'react';
import { Download } from 'lucide-react';
import { BackLink, Badge, Banner, Button, ListCard, PageHeader, Panel, SelectField } from '../../../design/index.jsx';
import { ActionSheet, Can, Facts, PagedRows, QueryState, When, useAct, useOne, usePlatformList } from '../../kit.jsx';
import { api } from '../../api.js';

const STATUS = {
  requested: { label: 'Requested', tone: 'neutral' },
  tester_added: { label: 'Tester added', tone: 'warn' },
  connected: { label: 'Connected', tone: 'good' },
};

/** Saves the CSV the server made (every cell already formula-safe) as a download. */
function saveFile({ fileName, csv }) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The beta setting: on while Meta's App Review is pending. Off makes Connect Instagram start Meta's login for everyone. */
function BetaSwitch() {
  const act = useAct();
  const query = useOne(['signup'], () => api.signup());
  const [open, setOpen] = useState(false);
  return (
    <QueryState query={query} label="Loading the beta setting">
      {(signup) => (
        <Panel title="Instagram beta" action={<Badge tone={signup.instagramBeta ? 'warn' : 'good'}>{signup.instagramBeta ? 'On' : 'Off'}</Badge>}>
          <div className="stack">
            <p>{signup.instagramBeta
              ? 'On: a business with no Instagram connected is asked to join the beta. Add each account below as a tester in Meta’s app roles, then mark it here.'
              : 'Off: Connect Instagram starts Meta’s login for everyone.'}</p>
            <Can route="platform.setInstagramBeta" fallback={<p className="gl-detail">Only a super admin can turn the beta on or off.</p>}>
              <Button variant="outline" onClick={() => setOpen(true)}>{signup.instagramBeta ? 'Turn the beta off' : 'Turn the beta on'}</Button>
              <ActionSheet
                open={open}
                title={signup.instagramBeta ? 'Turn the beta off' : 'Turn the beta on'}
                intro={signup.instagramBeta ? 'Do this once Meta has approved the app: everyone can then connect Instagram directly.' : 'Businesses with no Instagram connected will be asked to join the beta first.'}
                submitLabel={signup.instagramBeta ? 'Turn off' : 'Turn on'}
                onClose={() => setOpen(false)}
                onSubmit={(reason) => act(() => api.setInstagramBeta({ body: { on: !signup.instagramBeta, reason } }), 'The beta setting is changed.')}
              />
            </Can>
          </div>
        </Panel>
      )}
    </QueryState>
  );
}

function RequestRow({ request, onMark }) {
  const status = STATUS[request.status] ?? STATUS.requested;
  return (
    <div className="list-row" data-testid={`beta-${request.id}`}>
      <span className="list-row-main">
        <span className="list-row-title">@{request.igUsername} · {request.name || 'No name'}</span>
        <span className="list-row-meta">
          {request.business} · {request.email || 'no email'} · {request.phone || 'no phone'} · offers {request.marketingConsent ? 'yes' : 'no'} · <When value={request.createdAt} />
        </span>
      </span>
      <span className="pc-badges">
        <Badge tone={status.tone}>{status.label}</Badge>
        {request.status === 'requested' && <Button variant="soft" onClick={() => onMark(request)}>Mark tester added</Button>}
        {/* The "you were added" notification failed after the mark was saved: marking again sends it again. */}
        {request.status === 'tester_added' && request.notified === 'failed' && <Button variant="soft" onClick={() => onMark(request)}>Send again</Button>}
      </span>
    </div>
  );
}

export function BetaRequestsPage() {
  const act = useAct();
  const [status, setStatus] = useState('');
  const [marking, setMarking] = useState(null);
  const resend = marking?.status === 'tester_added';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const filters = status ? { status } : {};
  const requests = usePlatformList('beta-requests', api.betaRequests, filters);

  async function download() {
    setBusy(true);
    setError('');
    try {
      saveFile(await api.betaRequestsFile({ query: filters }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <BackLink to="/signup">Sign-up</BackLink>
      <PageHeader eyebrow="Bhava Console" title="Beta requests" actions={<Button variant="outline" loading={busy} onClick={download}><Download size={16} aria-hidden="true" /> Export CSV</Button>} />
      <BetaSwitch />
      {error && <Banner tone="bad">{error}</Banner>}
      <Facts rows={[['Adding a tester', 'In Meta’s app dashboard, App roles, then Roles: add the Instagram account as an Instagram Tester. Then mark it here.']]} />
      <SelectField label="Show" value={status} onChange={(event) => setStatus(event.target.value)}>
        <option value="">Every request</option>
        {Object.entries(STATUS).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
      </SelectField>
      <PagedRows query={requests} empty="No beta requests" emptyText="Requests appear here when a business joins the beta at Connect Instagram." label="Loading beta requests">
        {(items) => <ListCard>{items.map((request) => <RequestRow key={request.id} request={request} onMark={setMarking} />)}</ListCard>}
      </PagedRows>
      <ActionSheet
        open={Boolean(marking)}
        title={!marking ? 'Mark tester added' : resend ? `Send @${marking.igUsername}’s notice again` : `Mark @${marking.igUsername} as tester added`}
        intro={resend ? 'Sending the "you were added" notice failed last time. This tries it again.' : 'Only after adding the account in Meta. The owner is emailed the next steps when Bhava’s email is set up; otherwise this is only recorded.'}
        submitLabel={resend ? 'Send again' : 'Mark tester added'}
        onClose={() => setMarking(null)}
        onSubmit={(reason) => act(() => api.markBetaTesterAdded({ params: { id: marking.id }, body: { reason } }), resend ? 'Sent again.' : 'Marked as tester added.')}
      />
    </div>
  );
}
