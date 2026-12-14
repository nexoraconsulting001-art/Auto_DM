import React, { useState } from 'react';
import { View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useStrings } from '@bhava/app-core';
import { Badge, Banner, Button, Field, Text, Toggle, useTheme } from '@bhava/ui';
import { useServices } from '../../shell/hooks.js';
import { Refusal } from '../compliance/kit.js';

export const BETA_KEY = ['connect', 'beta'];

/** Whether to show the beta step: the setting is on and no Instagram account was ever connected. A server that can't say means no. */
export const showBeta = (beta, connection) => Boolean(beta?.on) && connection?.status === 'not_connected';

/** The beta setting and this business's request. A server without the beta answers an error, which means no beta step. */
export function useBeta() {
  const { api } = useServices();
  return useQuery({ queryKey: BETA_KEY, queryFn: () => api.instagramBeta.get(), retry: false });
}

function JoinForm({ initial, writable, onDone }) {
  const { api } = useServices();
  const { t } = useStrings();
  const theme = useTheme();
  const [igUsername, setUsername] = useState(initial?.igUsername ?? '');
  const [phone, setPhone] = useState(initial?.phone ?? '');
  // Never ticked for the person: only their own tap turns it on.
  const [values, setValues] = useState({ marketingConsent: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [missing, setMissing] = useState(false);
  async function submit() {
    if (!igUsername.trim()) return setMissing(true);
    setBusy(true);
    setError(null);
    try {
      onDone(await api.instagramBeta.join({ igUsername: igUsername.trim(), phone: phone.trim(), marketingConsent: values.marketingConsent === true }));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
    return undefined;
  }
  return (
    <View testID="connect-beta-form" style={{ gap: theme.space[2] }}>
      <Field testID="connect-beta-username" label={t('connect.beta.username')} hint={t('connect.beta.usernameHint')} value={igUsername} autoCapitalize="none" autoCorrect={false} error={missing && !igUsername.trim() ? t('connect.beta.usernameMissing') : undefined} onChangeText={setUsername} />
      <Field testID="connect-beta-phone" label={t('connect.beta.phone')} hint={t('connect.beta.phoneHint')} value={phone} keyboardType="phone-pad" onChangeText={setPhone} />
      <Toggle testID="connect-beta-consent" title={t('connect.beta.consent')} value={values.marketingConsent} onValueChange={(on) => setValues({ marketingConsent: on })} />
      <Refusal error={error} testID="connect-beta-refusal" />
      <Button testID="connect-beta-join" label={t('connect.beta.join')} busy={busy} disabled={!writable} onPress={submit} />
    </View>
  );
}

/**
 * The beta step at "Connect Instagram" (BETA-STEP), as in the web console: while Bhava's beta setting is on and nothing
 * is connected, join the beta first, then the next steps and the Connect button (which works once Meta's tester invite
 * is accepted). Otherwise `children`, the usual connect, unchanged. Screens that need no Instagram stay open meanwhile.
 */
export function BetaCard({ connection, canManage, writable, onConnect, connecting, children }) {
  const { t } = useStrings();
  const theme = useTheme();
  const queryClient = useQueryClient();
  const beta = useBeta();
  const [editing, setEditing] = useState(false);
  if (beta.isPending) return null;
  if (!showBeta(beta.data, connection)) return children;
  const request = beta.data.request;
  const added = request?.status === 'tester_added';
  return (
    <View testID="connect-beta" style={{ gap: theme.space[2] }}>
      <Text variant="small">{t('connect.beta.intro')}</Text>
      {!canManage && !request ? <Text variant="meta">{t('connect.askManager')}</Text> : null}
      {canManage && (!request || editing) ? <JoinForm initial={request} writable={writable} onDone={(data) => { queryClient.setQueryData(BETA_KEY, data); setEditing(false); }} /> : null}
      {request && !editing ? (
        <View testID="connect-beta-next" style={{ gap: theme.space[2] }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space[2] }}>
            <Text variant="body" style={{ flex: 1 }}>{t('connect.beta.requested', { username: request.igUsername })}</Text>
            <Badge label={t(added ? 'connect.beta.badgeAdded' : 'connect.beta.badgeRequested')} tone={added ? 'good' : 'neutral'} />
          </View>
          <Banner tone="info">{t(added ? 'connect.beta.added' : 'connect.beta.waiting')}</Banner>
          <Text variant="small">{t('connect.beta.accept')}</Text>
          <Text variant="small">{t('connect.beta.comeBack')}</Text>
          {canManage && onConnect ? <Button testID="connect-beta-connect" label={t('connect.ig.connect')} busy={connecting} disabled={!writable} accessibilityHint={t('connect.browserHint')} onPress={onConnect} /> : null}
          {canManage ? <Button testID="connect-beta-edit" kind="quiet" label={t('connect.beta.edit')} disabled={!writable} onPress={() => setEditing(true)} /> : null}
        </View>
      ) : null}
      <Text variant="meta">{t('connect.beta.explore')}</Text>
    </View>
  );
}
