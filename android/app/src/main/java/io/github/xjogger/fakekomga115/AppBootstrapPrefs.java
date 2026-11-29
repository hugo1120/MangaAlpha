package io.github.xjogger.fakekomga115;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.File;

final class AppBootstrapPrefs {
    enum Mode { UNSET, REMOTE, LOCAL }

    private final SharedPreferences prefs;

    AppBootstrapPrefs(Context context) {
        prefs = context.getSharedPreferences("bootstrap", Context.MODE_PRIVATE);
    }

    Mode mode() {
        try {
            return Mode.valueOf(prefs.getString("mode", Mode.UNSET.name()));
        } catch (IllegalArgumentException ignored) {
            return Mode.UNSET;
        }
    }

    String remoteUrl() {
        return prefs.getString("remoteUrl", "");
    }

    void useRemote(String address) {
        String url = ServerOrigin.parse(address).url;
        prefs.edit().putString("remoteUrl", url).putString("mode", Mode.REMOTE.name()).apply();
    }

    void useLocal() {
        prefs.edit().putString("mode", Mode.LOCAL.name()).apply();
    }

    void listen(SharedPreferences.OnSharedPreferenceChangeListener listener) {
        prefs.registerOnSharedPreferenceChangeListener(listener);
    }

    void unlisten(SharedPreferences.OnSharedPreferenceChangeListener listener) {
        prefs.unregisterOnSharedPreferenceChangeListener(listener);
    }

    static boolean hasExistingLibrary(Context context) {
        File files = context.getFilesDir();
        return new File(files, "library/fake-komga-115.db").exists()
                || new File(files, "data/mangaalpha.db").exists()
                || context.getSharedPreferences(ReaderService.PREFS, Context.MODE_PRIVATE).contains(ReaderService.KEY_PORT);
    }
}
