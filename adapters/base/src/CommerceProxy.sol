// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// The reference AgenticCommerce is upgradeable, so it runs behind this proxy.
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

contract CommerceProxy is ERC1967Proxy {
    constructor(address implementation, bytes memory init) ERC1967Proxy(implementation, init) {}
}
