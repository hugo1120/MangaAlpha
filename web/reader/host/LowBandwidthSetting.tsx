/*
 * Copyright (C) fake-komga-115 contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 */

import Alert from '@mui/material/Alert';
import { useState, useSyncExternalStore } from 'react';
import { CheckboxInput } from '@/base/components/inputs/CheckboxInput.tsx';
import { KomgaHostBridge } from '@/host/KomgaHostBridge.ts';

export const LowBandwidthSetting = () => {
    const preference = useSyncExternalStore(
        KomgaHostBridge.subscribeLowBandwidth,
        KomgaHostBridge.getLowBandwidthPreferences,
    );
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const locked = preference?.lowBandwidthPolicy === 'force_on';

    const save = async (checked: boolean) => {
        setSaving(true);
        setError('');
        try {
            await KomgaHostBridge.saveLowBandwidth(checked);
        } catch (err) {
            setError(err instanceof Error ? err.message : '保存省流模式失败');
        } finally {
            setSaving(false);
        }
    };

    return (
        <>
            <CheckboxInput
                primaryText="省流模式"
                secondaryText={locked ? '管理员已全服强制开启省流模式' : '页面最大宽度 1280px，JPEG 75%。'}
                checked={Boolean(preference?.lowBandwidthEffective)}
                disabled={locked || saving || !preference}
                onChange={(_, checked) => { void save(checked); }}
            />
            {error && <Alert severity="error">{error}</Alert>}
        </>
    );
};
