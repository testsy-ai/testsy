# Local Android QA demo

This synthetic app was authored locally for the separate mobile QA proof and is MIT-licensed (see `LICENSE`). It has no upstream app dependency, network permission, backend, actual authentication, payment, or order service. The displayed credentials and all business data are fake.

The app is native Java with Android system widgets. No web view, DOM, Gradle download, or model call is required. Build with installed Android platform 35/build tools 35.0.1 and a JDK:

```sh
fixtures/android/build.sh
```

The resulting local APK is `fixtures/android/build/qa-demo.apk`; generated APKs and the local demo signing key belong in the ignored `build/` directory. The signing password `android` is deliberately public and is only for this synthetic fixture. API 26 is the minimum; initial local execution targets the installed API 35 emulator.

## Deterministic journey and original assertions

1. Enter `demo@example.test` and `demo123`, then press **Sign in**.
2. Confirm **Product A** has unit price **$10.00** and quantity starts at **1**.
3. Press **Increase quantity** once. Confirm quantity is **2**.
4. Press **Add to cart**, then **Open cart**.
5. Confirm the cart contains **Product A**, quantity **2**, subtotal **$20.00**.
6. Press **Place demo order** and confirm **Synthetic order confirmed** with quantity **2** and order subtotal **$20.00**.

Selected quantity is bounded from 1 to 9. **Add to cart** adds the selected quantity to the existing cart; repeated clicks accumulate. **Back to catalog** retains cart and selected quantity within the current activity. **Start a new demo** returns to empty-cart login.

Every new activity creation resets login/cart/quantity. A reproducible new run must terminate the current process before launching; merely foregrounding an existing activity is not a reset. Example commands below require an already running designated emulator:

```sh
adb -s emulator-5554 install -r fixtures/android/build/qa-demo.apk
adb -s emulator-5554 shell am force-stop com.example.qademo
adb -s emulator-5554 shell am start -W -n com.example.qademo/.MainActivity --ez qaDefect false
```

## Seeded wrong-total defect

Launch with the explicit Boolean Intent extra `qaDefect=true` after force-stopping the app:

```sh
adb -s emulator-5554 shell am force-stop com.example.qademo
adb -s emulator-5554 shell am start -W -n com.example.qademo/.MainActivity --ez qaDefect true
```

The defective app shows **$25.00** for two $10.00 units in both the cart and confirmation. The original expected subtotal remains **$20.00**. This is an authored application defect and must be reported as a failed assertion; the engine must never revise the expected amount to match it. Other quantities retain the normal total. The mode is only supplied by the launch extra and is not disclosed in the UI.

## Stable native accessibility selectors

Each selector is a widget's `contentDescription`; Appium accessibility IDs use the corresponding value (for example `~qa_login`). Text values must be read from the widget's text, rather than inferred from its selector.

| Selector | Widget/evidence |
| --- | --- |
| `qa-screen-title` | Current screen title |
| `qa_email` | Synthetic email input |
| `qa_password` | Synthetic password input |
| `qa_login` | Sign-in button |
| `qa-login-error` | Invalid-credential message |
| `qa_product_title` | Catalog product identity |
| `qa_product_price` | Catalog unit price |
| `qa_quantity` | Selected quantity |
| `qa_qty_plus` / `qa_qty_minus` | Quantity controls |
| `qa_add_to_cart` | Add selected quantity to cart |
| `qa-cart-notice` | Catalog cart status |
| `qa_open_cart` | Open cart button |
| `qa-cart-empty` | Empty cart message |
| `qa-cart-product` / `qa_cart_quantity` | Cart product and quantity |
| `qa_cart_subtotal` | Actual displayed cart subtotal |
| `qa_place_order` | Synthetic order button |
| `qa-back-to-catalog` | Return to catalog button |
| `qa_order_confirmation` | Confirmation message |
| `qa-order-product` / `qa-order-subtotal` | Confirmation product/quantity and actual amount |
| `qa-new-demo` | Reset the journey within the current activity |

Build/signature verification alone does not prove emulator installation, accessibility, keyboard behavior, or Appium readiness. Live scripted controls must establish those separately before AI cold evaluation.
