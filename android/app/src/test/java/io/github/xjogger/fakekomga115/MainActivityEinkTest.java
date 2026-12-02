package io.github.xjogger.fakekomga115;

import android.net.Uri;
import android.os.Looper;
import android.view.ViewGroup;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;

import io.github.xjogger.fakekomga115.shell.AppBootstrapPrefs;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;

import java.util.Collections;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, shadows = MainActivityEinkTest.ShadowServiceWorkerController.class)
public class MainActivityEinkTest {
    private static final String SERVER = "https://manga.example.com";

    @Test public void switchingModesOnTheSameServerLoadsTheStandardShelfImmediately() {
        AppBootstrapPrefs prefs = einkPreferences();
        try (ActivityController<MainActivity> controller = Robolectric.buildActivity(MainActivity.class).setup()) {
            MainActivity activity = controller.get();
            shadowOf(Looper.getMainLooper()).idle();
            assertEquals(SERVER + "/eink", shadowOf(shelf(activity)).getLastLoadedUrl());

            prefs.useRemote(SERVER);
            shadowOf(Looper.getMainLooper()).idle();
            assertEquals(SERVER + "/?standard=1", shadowOf(shelf(activity)).getLastLoadedUrl());
        }
    }

    @Test public void onlyTheSettingsLinkWithAUserGestureOpensNativeSettings() {
        einkPreferences();
        try (ActivityController<MainActivity> controller = Robolectric.buildActivity(MainActivity.class).setup()) {
            MainActivity activity = controller.get();
            shadowOf(Looper.getMainLooper()).idle();
            WebView shelf = shelf(activity);
            assertTrue(shelf.getWebViewClient().shouldOverrideUrlLoading(shelf, settingsRequest(false)));
            assertNull(shadowOf(activity).getNextStartedActivity());
            assertTrue(shelf.getWebViewClient().shouldOverrideUrlLoading(shelf, settingsRequest(true)));
            assertEquals(SettingsActivity.class.getName(), shadowOf(activity).getNextStartedActivity().getComponent().getClassName());
        }
    }

    private static AppBootstrapPrefs einkPreferences() {
        AppBootstrapPrefs prefs = new AppBootstrapPrefs(RuntimeEnvironment.getApplication());
        prefs.useEinkRemote(SERVER);
        return prefs;
    }

    private static WebView shelf(MainActivity activity) {
        ViewGroup content = activity.findViewById(android.R.id.content);
        ViewGroup frame = (ViewGroup) content.getChildAt(0);
        ViewGroup viewer = (ViewGroup) frame.getChildAt(0);
        return (WebView) viewer.getChildAt(0);
    }

    private static WebResourceRequest settingsRequest(boolean gesture) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(SERVER + "/__android/settings"); }
            @Override public boolean isForMainFrame() { return true; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return gesture; }
            @Override public String getMethod() { return "GET"; }
            @Override public Map<String, String> getRequestHeaders() { return Collections.emptyMap(); }
        };
    }

    @Implements(ServiceWorkerController.class)
    public static class ShadowServiceWorkerController {
        @Implementation
        protected static ServiceWorkerController getInstance() {
            // Robolectric's WebView does not run a Chromium service worker.
            return new ServiceWorkerController() {
                @Override public void setServiceWorkerClient(ServiceWorkerClient client) {}

                @Override public ServiceWorkerWebSettings getServiceWorkerWebSettings() {
                    return new ServiceWorkerWebSettings() {
                        @Override public void setCacheMode(int mode) {}
                        @Override public int getCacheMode() { return 0; }
                        @Override public void setAllowContentAccess(boolean allow) {}
                        @Override public boolean getAllowContentAccess() { return false; }
                        @Override public void setAllowFileAccess(boolean allow) {}
                        @Override public boolean getAllowFileAccess() { return false; }
                        @Override public void setBlockNetworkLoads(boolean block) {}
                        @Override public boolean getBlockNetworkLoads() { return true; }
                    };
                }
            };
        }
    }
}
