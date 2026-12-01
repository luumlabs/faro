# License texts for Faro Mobile’s native libraries

`cordova/`: Capacitor for iOS carries Apache Cordova's iOS code (`node_modules/@capacitor/ios/CapacitorCordova`), whose
package ships neither the Apache License 2.0 nor Cordova's NOTICE. `LICENSE` is the Apache License 2.0 as
https://www.apache.org/licenses/LICENSE-2.0.txt publishes it, and `NOTICE` is the one in
https://github.com/apache/cordova-ios (`NOTICE`).

`mobile/scripts/ios-licenses.sh` puts them, with the other native parts' texts, into the app when it is built.

The Android build reads the licenses from the resolved runtime dependencies’ POMs, the notices shipped in their AARs and JARs, and the Go module list embedded in each native library. Cordova Android 14.0.1 omits its upstream notice from the AAR. Its text is kept in `cordova-android/NOTICE`. [Cordova Android NOTICE](https://github.com/apache/cordova-android/blob/14.0.1/NOTICE)
