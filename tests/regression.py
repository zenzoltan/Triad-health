"""Triad Health browser regressions. Use Python Playwright with Chromium installed.

Run python tests/regression.py from the repository root.
A disposable browser context and loopback server isolate all storage.
"""
import os
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright


def verify(page):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    evaluate = page.evaluate
    evaluate("""() => {
        go('Home');
        s.foldedHome = {Sleep: true};
        const recipe = {name: 'Morning bowl', saved: true, slots: [0],
          time: 5, life: 1, items: [['Oats', 50, 1], ['Pumpkin seeds', 15, 4], ['Broccoli', 45, 1]]};
        const id = s.recipes.push(recipe) - 1;
        s.daily[shift(today(), -1)] = [{r: id, slot: 0, eaten: true, mult: 1}];
        addStock('Oats', 100, 1);
        addStock('Pumpkin seeds', 30, 4);
        save();
    }""")
    page.locator(".home-recipe-name").first.tap()
    page.locator(".home-recipe-picker input").fill("Morning bowl")
    page.locator("[data-choice]").first.tap()
    meal = page.locator("details.homemeal").first
    meal.locator("summary .muted").first.tap()
    for width in (320, 360, 384, 390, 412, 430):
        page.set_viewport_size({"width": width, "height": 800})
        assert evaluate("document.documentElement.scrollWidth === innerWidth"), width

    def remove(name):
        meal.get_by_role("button", name=f"Remove {name} from Breakfast", exact=True).tap()

    remove("Broccoli")
    assert evaluate("""effectiveRecipe(daily()[0]).items.length === 2 &&
        effectiveRecipe(s.daily[shift(today(), -1)][0]).items.length === 3 &&
        s.recipes.at(-1).items.length === 3""")
    page.locator("#undoToast button").tap()
    assert meal.locator(".alignedfood").count() == 3
    remove("Broccoli")
    quantity = meal.locator(".alignedfood input").first
    quantity.fill("40.5")
    quantity.press("Enter")
    meal.locator("input[type=checkbox]").first.tap()
    assert evaluate("daily()[0].eaten && stockAmount('Oats') === 59.5")
    remove("Pumpkin seeds")
    assert evaluate("stockAmount('Pumpkin seeds') === 30 && stockAmount('Oats') === 59.5")
    page.reload()
    assert evaluate("effectiveRecipe(daily()[0]).items.length === 1")
    meal.locator("summary .muted").first.tap()
    remove("Oats")
    assert evaluate("!daily()[0] && stockAmount('Oats') === 100")
    page.locator("#undoToast button").tap()
    evaluate("toggleMealEaten(0,false);setStockPortions(0,2);toggleMealEaten(0,true)")
    assert evaluate("stockAmount('Oats') === 19")
    remove("Oats")
    assert evaluate("stockAmount('Oats') === 100")
    assert not errors, errors


def main():
    directory = Path(__file__).resolve().parents[1]
    handler = partial(SimpleHTTPRequestHandler, directory=directory)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            page = browser.new_page(is_mobile=True, has_touch=True, timezone_id="Europe/Budapest",
                                    service_workers="block", viewport={"width": 360, "height": 800})
            page.on("dialog", lambda d: d.dismiss())
            page.goto(f"http://127.0.0.1:{server.server_port}/")
            verify(page)
        finally:
            browser.close()
            server.shutdown()


if __name__ == "__main__":
    main()
