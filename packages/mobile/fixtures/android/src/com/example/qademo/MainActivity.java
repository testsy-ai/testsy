package com.example.qademo;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.view.Window;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** Locally authored synthetic fixture. Every activity creation starts a new journey. */
public final class MainActivity extends Activity {
    private static final String DEMO_EMAIL = "demo@example.test";
    private static final String DEMO_PASSWORD = "demo123";
    private LinearLayout content;
    private boolean defect;
    private boolean crash;
    private int quantity;
    private int cartQuantity;
    private TextView quantityLabel;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        defect = getIntent().getBooleanExtra("qaDefect", false);
        // Seeded crash for the engine's crash detection: placing the order throws (an uncaught exception, FATAL EXCEPTION).
        crash = getIntent().getBooleanExtra("qaCrash", false);
        quantity = 1;
        cartQuantity = 0;
        showLogin();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void screen(String title) {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Color.rgb(247, 249, 252));
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(20), dp(24), dp(24));
        scroll.addView(content, new ScrollView.LayoutParams(
            ScrollView.LayoutParams.MATCH_PARENT, ScrollView.LayoutParams.WRAP_CONTENT));
        setContentView(scroll);
        // Android 15 edge-to-edge enforcement requires content to respect system bars.
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        scroll.requestApplyInsets();
        TextView heading = text(title, "qa-screen-title");
        heading.setTextSize(28);
        text("Local synthetic demo · no payment or network", "qa-demo-notice").setTextSize(14);
    }

    private TextView text(String value, String description) {
        TextView label = new TextView(this);
        label.setText(value);
        label.setTextSize(20);
        label.setTextColor(Color.rgb(22, 35, 54));
        label.setContentDescription(description);
        label.setPadding(0, dp(10), 0, dp(10));
        content.addView(label, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return label;
    }

    private Button button(String value, String description, View.OnClickListener action) {
        Button control = new Button(this);
        control.setText(value);
        control.setTextSize(17);
        control.setAllCaps(false);
        control.setContentDescription(description);
        control.setMinHeight(dp(52));
        control.setOnClickListener(action);
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        layout.topMargin = dp(8);
        content.addView(control, layout);
        return control;
    }

    private EditText field(String hint, String description, int inputType) {
        EditText input = new EditText(this);
        input.setHint(hint);
        input.setTextSize(18);
        input.setContentDescription(description);
        input.setInputType(inputType);
        input.setSingleLine(true);
        input.setMinHeight(dp(56));
        content.addView(input, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return input;
    }

    private void hideKeyboard() {
        View focus = getCurrentFocus();
        if (focus != null) {
            InputMethodManager keyboard = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            if (keyboard != null) keyboard.hideSoftInputFromWindow(focus.getWindowToken(), 0);
            focus.clearFocus();
        }
    }

    private void showLogin() {
        screen("Sign in");
        text("Email: " + DEMO_EMAIL + "\nPassword: " + DEMO_PASSWORD, "qa-demo-credentials").setTextSize(16);
        EditText email = field("Demo email", "qa_email",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        EditText password = field("Demo password", "qa_password",
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        TextView error = text("", "qa-login-error");
        button("Sign in", "qa_login", view -> {
            if (!DEMO_EMAIL.equals(email.getText().toString()) ||
                    !DEMO_PASSWORD.equals(password.getText().toString())) {
                error.setText("Use the displayed synthetic demo credentials.");
                return;
            }
            hideKeyboard();
            showCatalog();
        });
    }

    private void showCatalog() {
        screen("Catalog");
        text("Product A", "qa_product_title").setTextSize(24);
        text("Unit price: $10.00", "qa_product_price");
        quantityLabel = text("Quantity: " + quantity, "qa_quantity");
        button("Increase quantity", "qa_qty_plus", view -> {
            if (quantity < 9) quantity++;
            quantityLabel.setText("Quantity: " + quantity);
        });
        button("Decrease quantity", "qa_qty_minus", view -> {
            if (quantity > 1) quantity--;
            quantityLabel.setText("Quantity: " + quantity);
        });
        TextView notice = text(cartQuantity == 0 ? "Your cart is empty." :
            "Cart contains " + cartQuantity + " units of Product A.", "qa-cart-notice");
        button("Add to cart", "qa_add_to_cart", view -> {
            cartQuantity += quantity;
            notice.setText("Added " + cartQuantity + " units of Product A to cart.");
        });
        button("Open cart", "qa_open_cart", view -> showCart());
    }

    private String subtotal() {
        int dollars = defect && cartQuantity == 2 ? 25 : cartQuantity * 10;
        return "$" + dollars + ".00";
    }

    private void showCart() {
        screen("Cart");
        if (cartQuantity == 0) {
            text("Your cart is empty.", "qa-cart-empty");
        } else {
            text("Product A", "qa-cart-product");
            text("Quantity: " + cartQuantity, "qa_cart_quantity");
            text("Subtotal: " + subtotal(), "qa_cart_subtotal").setTextSize(26);
            button("Place demo order", "qa_place_order", view -> { if (crash) throw new IllegalStateException("Payment session missing (qaCrash fixture)"); showConfirmation(); });
        }
        button("Back to catalog", "qa-back-to-catalog", view -> showCatalog());
    }

    private void showConfirmation() {
        screen("Order confirmation");
        text("Synthetic order confirmed", "qa_order_confirmation").setTextSize(24);
        text("Product A · Quantity: " + cartQuantity, "qa-order-product");
        text("Order subtotal: " + subtotal(), "qa-order-subtotal");
        text("No payment was taken and no order was sent.", "qa-order-notice").setTextSize(16);
        button("Start a new demo", "qa-new-demo", view -> {
            quantity = 1;
            cartQuantity = 0;
            showLogin();
        });
    }
}
