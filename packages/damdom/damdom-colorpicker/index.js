import { styleToRGBA } from '@damienmortini/math';

export default class DamdomColorPickerElement extends HTMLElement {
  static get observedAttributes() {
    return ['value', 'disabled'];
  }

  #ready = Promise.resolve();

  // Nothing to wait for: the element is usable as soon as it is created.
  get ready() {
    return this.#ready;
  }

  constructor() {
    super();

    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host {
          display: inline-flex;
          align-items: center;
        }
        :host([hidden]) {
          display: none;
        }
        input {
          flex: 1;
          width: 100%;
        }
        input[type=color] {
          box-sizing: border-box;
          height: 20px;
        }
      </style>
      <input type="color">
      <input type="text">
    `;

    /** @type {HTMLInputElement} */
    this._colorInput = this.shadowRoot.querySelector('input[type=color]');
    /** @type {HTMLInputElement} */
    this._textInput = this.shadowRoot.querySelector('input[type=text]');

    this._valueAsHexadecimal = this._colorInput.value;

    this._colorInput.addEventListener('input', (event) => {
      event.stopPropagation();
      this.value = this._colorInput.value;
      this.dispatchEvent(new Event('input', {
        bubbles: true,
      }));
    });

    this._textInput.addEventListener('input', (event) => {
      event.stopPropagation();
      this.value = this._textInput.value;
      this.dispatchEvent(new Event('input', {
        bubbles: true,
      }));
    });
  }

  attributeChangedCallback(name, oldValue, newValue) {
    switch (name) {
      case 'value':
        try {
          this.value = new Function(`return ${newValue}`).apply(this);
        }
        catch (error) {
          this.value = newValue;
        }
        break;
      case 'disabled':
        this._colorInput.disabled = this.disabled;
        this._textInput.disabled = this.disabled;
        break;
    }
  }

  get disabled() {
    return this.hasAttribute('disabled');
  }

  set disabled(value) {
    if (value) {
      this.setAttribute('disabled', '');
    }
    else {
      this.removeAttribute('disabled');
    }
  }

  get valueAsHexadecimal() {
    return this._valueAsHexadecimal;
  }

  get value() {
    return this._value;
  }

  set value(value) {
    const hexadecimalValue = this._valueToHexadecimal(value);

    // _valueAsHexadecimal starts as the colour input's own default, so an element
    // whose first value is that colour would otherwise skip the whole setter:
    // no text field, and no _value to read back.
    if (hexadecimalValue === this._valueAsHexadecimal && this._value !== undefined) return;

    this._valueAsHexadecimal = hexadecimalValue;

    if (typeof this._value === 'object' && typeof value === 'string') {
      const RGBA = styleToRGBA(this._valueAsHexadecimal);
      if (this._value.r !== undefined) {
        [this._value.r, this._value.g, this._value.b] = [RGBA[0], RGBA[1], RGBA[2]];
      }
      else if (this._value.x !== undefined) {
        [this._value.x, this._value.y, this._value.z] = [RGBA[0], RGBA[1], RGBA[2]];
      }
      else {
        [this._value[0], this._value[1], this._value[2]] = [RGBA[0], RGBA[1], RGBA[2]];
      }
    }
    else if (typeof this._value === 'object' && typeof value === 'object') {
      if (this._value.r !== undefined) {
        [this._value.r, this._value.g, this._value.b] = [value.r, value.g, value.b];
      }
      else if (this._value.x !== undefined) {
        [this._value.x, this._value.y, this._value.z] = [value.x, value.y, value.z];
      }
      else {
        [this._value[0], this._value[1], this._value[2]] = [value[0], value[1], value[2]];
      }
    }
    else {
      this._value = value;
    }

    this._textInput.value = typeof value === 'string' ? value : this._valueAsHexadecimal;
    this._colorInput.value = this._valueAsHexadecimal;

    this.dispatchEvent(new Event('change', {
      bubbles: true,
    }));
  }

  _valueToHexadecimal(value) {
    let RGBA;

    if (typeof value === 'string' && value.startsWith('#') && value.length === 7) {
      return value;
    }
    else if (typeof value === 'string') {
      RGBA = styleToRGBA(value);
    }
    else if (value.r !== undefined) {
      RGBA = [value.r, value.g, value.b, 1];
    }
    else if (value.x !== undefined) {
      RGBA = [value.x, value.y, value.z, 1];
    }
    else {
      RGBA = [value[0], value[1], value[2], 1];
    }

    return `#${Math.floor(RGBA[0] * 255).toString(16).padStart(2, '0')}${Math.floor(RGBA[1] * 255).toString(16).padStart(2, '0')}${Math.floor(RGBA[2] * 255).toString(16).padStart(2, '0')}`;
  }
}

window.customElements.define('damdom-colorpicker', DamdomColorPickerElement);
