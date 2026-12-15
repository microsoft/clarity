import { ConsentData, ConsentSource, ConsentState, ConsentType, Constant, Dimension, Event, GCMConsent } from "@clarity-types/data";
import * as dimension from "@src/data/dimension";
import encode from "./encode";
import { consentv2 } from "@src/data/metadata";
import coreConfig from "@src/core/config";

export let data: ConsentData = null;
let updateConsent: boolean = true;

export function start(): void {
    const ics = window.google_tag_data?.ics;
    updateConsent = true;
    if (ics?.addListener) {
        ics.addListener(
            [Constant.AdStorage, Constant.AnalyticsStorage],
            processConsent
        );
    }
}

export function stop(): void {
    updateConsent = true;
}

function processConsent(): void {
    processGcmConsent(false);
}

function processGcmConsent(adsOnly: boolean): void {
    const ics = window.google_tag_data?.ics;
    if (!ics?.getConsentState) {
        return;
    }

    try {
        const consentState: ConsentState = { source: ConsentSource.GCM };
        if (!adsOnly) {
            const analytics_storage = ics.getConsentState(Constant.AnalyticsStorage);
            consentState.analytics_Storage = analytics_storage === GCMConsent.Granted ? Constant.Granted : Constant.Denied;
        }
        const ad_storage = ics.getConsentState(Constant.AdStorage);
        consentState.ad_Storage = ad_storage === GCMConsent.Granted ? Constant.Granted : Constant.Denied;
        consentv2(consentState);
    } catch {
        // Handle GTM errors gracefully (e.g., misconfigured consent initialization)
        return;
    }
}

export function config(consent: ConsentData): void {
    trackConsent(consent.analytics_Storage ? ConsentType.Implicit : ConsentType.None);
    data = consent;
}

// When we get consent signal as false, we restart the service and track config as false.
export function consent(): void {
    trackConsent(ConsentType.General);
}

function trackConsent(consent: ConsentType): void {
    dimension.log(Dimension.Consent, "" + consent);
}

export function trackConsentv2(consent: ConsentData): void {
    data = consent;
    encode(Event.Consent);
}

// Compute function is called every upload, but we only want to send consent data once.
export function compute(): void {
    if (updateConsent) {
        encode(Event.Consent);
        updateConsent = false;
        if (!coreConfig.track || (data?.source === ConsentSource.Cookie && !data.ad_Storage)) {
            const ics = window.google_tag_data?.ics;
            if (ics?.usedUpdate) {
                processGcmConsent(coreConfig.track);
            }
        }
    }
}