# android/app/proguard-rules.pro — project-specific ProGuard / R8 rules.
#
# L11: the release build now runs with minifyEnabled true, so R8 strips
# anything it cannot see being used. Capacitor, Cordova plugins and the
# Capgo updater all rely on reflection / annotations, so they need explicit
# keep rules or the release APK breaks at runtime. These rules cover the
# Capacitor bridge, every @PluginMethod, Cordova plugins, WebView
# JavascriptInterface methods, and Firebase. Test the release build on a
# device before shipping.
#
# Keep the Capacitor bridge and all plugin classes reachable via reflection.
-keepattributes *Annotation*
-keep class com.getcapacitor.** { *; }
-keepclassmembers class ** {
    @com.getcapacitor.PluginMethod <methods>;
}
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin {
    <methods>;
}

# Cordova plugins (capacitor-cordova-android-plugins) and the Cordova core.
-keep class org.apache.cordova.** { *; }
-keep class com.getcapacitor.cordova.** { *; }

# WebView JavaScript interfaces: methods called from JS must survive.
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Firebase / Google Play services: keep the classes the google-services
# plugin and FCM reference by name.
-keep class com.google.firebase.** { *; }
-keep class com.google.android.gms.** { *; }

# R8 missing-class fix (release build failed 2026-12-05 in minifyReleaseWithR8):
# firebase-installations-ktx references com.google.firebase.ktx.Firebase
# (firebase-common-ktx), which is not on the classpath. The app uses the
# Java Firebase APIs (FCM, Google Sign-In), never the Kotlin extensions, so
# this class is never loaded at runtime. -dontwarn silences R8's
# missing-class error; -keep above cannot, it only keeps classes that exist.
-dontwarn com.google.firebase.ktx.Firebase

# Keep line numbers for release stack traces (does not keep source names).
-keepattributes SourceFile,LineNumberTable
