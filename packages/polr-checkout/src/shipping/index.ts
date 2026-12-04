export type { ShippingInput, ShippingResolver, ShippingResult } from "./shipping";
export { fixedShipping } from "./fixed-shipping";
export type { FixedShippingOptions } from "./fixed-shipping";
export { customShipping } from "./custom-shipping";
export type { CustomShippingOptions } from "./custom-shipping";
export { zoneShipping, isPointInPolygon } from "./zone-shipping/index";
export type { ZoneGeometry, ZoneShippingOptions, ZoneShippingZone } from "./zone-shipping/index";
export { geoapify } from "./zone-shipping/geocoders/geoapify";
export type { Geocoder, GeoapifyOptions } from "./zone-shipping/geocoders/geoapify";
